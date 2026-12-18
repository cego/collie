import * as Arr from "effect/Array";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Path } from "effect";
import { SDK_DECLARATIONS, sdkModules } from "../src/engine";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";

const repoRoot = pipe(new URL("..", import.meta.url).pathname, Str.replace(/\/$/, ""));
const tsrsBin = `${repoRoot}/node_modules/.bin/tsrs`;

const PARITY_CHECK = `import type { Effect } from "effect";
import type * as Declared from "collie";
import type * as RealAgents from "${repoRoot}/src/agents.ts";
import type * as RealDefinitions from "${repoRoot}/src/definitions.ts";
import type * as RealSdk from "${repoRoot}/src/sdk.ts";

type AssertTrue<T extends true> = T;
type AssertAllTrue<T extends Readonly<Record<string, true>>> = T;
type AssertNotUnknown<T> = [unknown] extends [T] ? false : true;

type SameKeys<A, B> = [Exclude<keyof A, keyof B>, Exclude<keyof B, keyof A>] extends [never, never]
  ? true
  : {
      readonly missingInDeclared: Exclude<keyof A, keyof B>;
      readonly extraInDeclared: Exclude<keyof B, keyof A>;
    };

type AssignableBothWays<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : { readonly realNotAssignableToDeclared: [B, "not assignable to", A] }
  : { readonly declaredNotAssignableToReal: [A, "not assignable to", B] };

// Exact equality catches optional-field additions/removals and readonly drift that mutual assignability misses.
type ExactEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : { readonly notExactEqual: [A, B] };

type NormalizeService<R> = R extends Declared.Run | RealSdk.Run
  ? "collie/Run"
  : R extends Declared.Host | RealSdk.Host
    ? "collie/Host"
    : R;

type NormalizeTaggedError<E> = E extends { readonly _tag: "WorkflowError"; readonly reason: infer R }
  ? { readonly _tag: "WorkflowError"; readonly reason: R }
  : E extends { readonly _tag: "AgentUncertain"; readonly operation: infer O; readonly reason: infer R }
    ? { readonly _tag: "AgentUncertain"; readonly operation: O; readonly reason: R }
    : E extends { readonly _tag: "AgentParked"; readonly operation: infer O; readonly reason: infer R }
      ? { readonly _tag: "AgentParked"; readonly operation: O; readonly reason: R }
      : E;

type NormalizeReturn<T> = T extends Effect.Effect<infer A, infer E, infer R>
  ? { readonly A: A; readonly E: NormalizeTaggedError<E>; readonly R: NormalizeService<R> }
  : T;

type MethodParity<
  RealFn extends (...args: never[]) => unknown,
  DeclaredFn extends (...args: never[]) => unknown,
> = [
  ExactEqual<Parameters<DeclaredFn>, Parameters<RealFn>>,
  ExactEqual<NormalizeReturn<ReturnType<DeclaredFn>>, NormalizeReturn<ReturnType<RealFn>>>,
] extends [true, true]
  ? true
  : {
      readonly params: ExactEqual<Parameters<DeclaredFn>, Parameters<RealFn>>;
      readonly returns: ExactEqual<
        NormalizeReturn<ReturnType<DeclaredFn>>,
        NormalizeReturn<ReturnType<RealFn>>
      >;
    };

type MemberParities<Real, Declared, Keys extends keyof Real & keyof Declared> = {
  readonly [K in Keys]: Real[K] extends (...args: never[]) => unknown
    ? Declared[K] extends (...args: never[]) => unknown
      ? MethodParity<Real[K], Declared[K]>
      : { readonly kindMismatch: K }
    : ExactEqual<Declared[K], Real[K]>;
};

// 1. Every AgentsApi member declared in SDK_DECLARATIONS exists on and matches src/agents.ts
type _agentsApiKeys = AssertTrue<
  Exclude<keyof Declared.AgentsApi, keyof RealAgents.AgentsApi> extends never ? true : false
>;
type _agentsApiMembers = AssertAllTrue<
  MemberParities<RealAgents.AgentsApi, Declared.AgentsApi, keyof RealAgents.AgentsApi & keyof Declared.AgentsApi>
>;
type _steerOptionKeys = AssertTrue<
  SameKeys<Parameters<RealAgents.AgentsApi["steer"]>[0], Parameters<Declared.AgentsApi["steer"]>[0]>
>;

// 2. AgentAsk and Launched have exact key and type parity with src/agents.ts
type _agentAskKeys = AssertTrue<SameKeys<RealAgents.AgentAsk, Declared.AgentAsk>>;
type _agentAskTypes = AssertTrue<ExactEqual<Declared.AgentAsk, RealAgents.AgentAsk>>;
type _launchedKeys = AssertTrue<SameKeys<RealAgents.Launched, Declared.Launched>>;
type _launchedTypes = AssertTrue<ExactEqual<Declared.Launched, RealAgents.Launched>>;

// 3. Every HostApi member declared in SDK_DECLARATIONS matches src/sdk.ts
type _hostApiKeys = AssertTrue<SameKeys<RealSdk.HostApi, Declared.HostApi>>;
type _hostApiMembers = AssertAllTrue<
  MemberParities<
    RealSdk.HostApi,
    Declared.HostApi,
    Exclude<keyof RealSdk.HostApi & keyof Declared.HostApi, "claim">
  >
>;
type ProbeErr = { readonly __probeErr: true };
type ProbeEnv = { readonly __probeEnv: true };
declare function invokeDeclaredClaim(
  fn: Declared.HostApi["claim"],
  opts: {
    readonly runId: string;
    readonly cwd: string;
    readonly adopting: Effect.Effect<boolean, ProbeErr, ProbeEnv>;
    readonly say: (line: string) => Effect.Effect<void, ProbeErr, ProbeEnv>;
    readonly deploys?: {
      readonly applications: ReadonlyArray<string>;
      readonly jobs: ReadonlyArray<string>;
    };
    readonly free?: boolean;
  },
): ReturnType<typeof fn<ProbeErr, ProbeEnv>>;
declare function invokeRealClaim(
  fn: RealSdk.HostApi["claim"],
  opts: {
    readonly runId: string;
    readonly cwd: string;
    readonly adopting: Effect.Effect<boolean, ProbeErr, ProbeEnv>;
    readonly say: (line: string) => Effect.Effect<void, ProbeErr, ProbeEnv>;
    readonly deploys?: {
      readonly applications: ReadonlyArray<string>;
      readonly jobs: ReadonlyArray<string>;
    };
    readonly free?: boolean;
  },
): ReturnType<typeof fn<ProbeErr, ProbeEnv>>;
type _hostClaim = AssertTrue<
  ExactEqual<
    NormalizeReturn<ReturnType<typeof invokeDeclaredClaim>>,
    NormalizeReturn<ReturnType<typeof invokeRealClaim>>
  >
>;
type _measurePlan = AssertTrue<
  ExactEqual<
    Parameters<Declared.HostApi["measure"]>[0]["plan"],
    typeof RealSdk.BenchmarkPlan.Encoded
  >
>;
type _benchmarkPlanType = AssertTrue<ExactEqual<Declared.BenchmarkPlan, RealSdk.BenchmarkPlan>>;

// 4. Exported agent, child, prompt, and issue types match src/agents.ts and src/sdk.ts
type _steeredKeys = AssertTrue<SameKeys<RealAgents.Steered, Declared.Steered>>;
type _steered = AssertTrue<ExactEqual<Declared.Steered, RealAgents.Steered>>;
type _promptPartsKeys = AssertTrue<SameKeys<RealAgents.PromptParts, Declared.PromptParts>>;
type _promptParts = AssertTrue<ExactEqual<Declared.PromptParts, RealAgents.PromptParts>>;
type _childAskKeys = AssertTrue<SameKeys<RealSdk.ChildAsk, Declared.ChildAsk>>;
type _childAsk = AssertTrue<ExactEqual<Declared.ChildAsk, RealSdk.ChildAsk>>;
type _issueRefKeys = AssertTrue<SameKeys<RealSdk.IssueRef, Declared.IssueRef>>;
type _issueRef = AssertTrue<ExactEqual<Declared.IssueRef, RealSdk.IssueRef>>;
type _issueKeys = AssertTrue<SameKeys<RealSdk.Issue, Declared.Issue>>;
type _issue = AssertTrue<ExactEqual<Declared.Issue, RealSdk.Issue>>;

// 4. Declarations (including path, outcome, actions, hints) match src/sdk.ts with exact keys/optionality
type _inputStrategy = AssertTrue<
  ExactEqual<Declared.InputStrategy, RealDefinitions.InputStrategy>
>;
type _outcomeContractKeys = AssertTrue<SameKeys<RealSdk.OutcomeContract, Declared.OutcomeContract>>;
type _outcomeContract = AssertTrue<ExactEqual<Declared.OutcomeContract, RealSdk.OutcomeContract>>;
type _actionFactsKeys = AssertTrue<SameKeys<RealSdk.ActionFacts, Declared.ActionFacts>>;
type _actionFacts = AssertTrue<ExactEqual<Declared.ActionFacts, RealSdk.ActionFacts>>;
type _actionProviderKeys = AssertTrue<SameKeys<RealSdk.ActionProvider, Declared.ActionProvider>>;
type _actionProvider = AssertTrue<ExactEqual<Declared.ActionProvider, RealSdk.ActionProvider>>;
type _followUpKeys = AssertTrue<SameKeys<RealSdk.FollowUp, Declared.FollowUp>>;
type _followUp = AssertTrue<ExactEqual<Declared.FollowUp, RealSdk.FollowUp>>;
type _stepMetaKeys = AssertTrue<SameKeys<RealSdk.StepMeta, Declared.StepMeta>>;
type _stepMeta = AssertTrue<ExactEqual<Declared.StepMeta, RealSdk.StepMeta>>;
type _stepCall = AssertTrue<ExactEqual<Declared.StepCall, RealSdk.StepCall>>;
type _stepKeys = AssertTrue<SameKeys<RealSdk.Step, Declared.Step>>;

// Instantiate Step's generic call signature with a concrete ProbeEnv so R never collapses to unknown.
const callDeclaredStep = (
  step: Declared.Step,
  work: Effect.Effect<string, number, ProbeEnv>,
  place?: Declared.StepCall,
) => step(work, place);
const callRealStep = (
  step: RealSdk.Step,
  work: Effect.Effect<string, number, ProbeEnv>,
  place?: RealSdk.StepCall,
) => step(work, place);
type DeclaredStepOut = NormalizeReturn<ReturnType<typeof callDeclaredStep>>;
type RealStepOut = NormalizeReturn<ReturnType<typeof callRealStep>>;
type _stepRNotUnknownDeclared = AssertTrue<AssertNotUnknown<DeclaredStepOut["R"]>>;
type _stepRNotUnknownReal = AssertTrue<AssertNotUnknown<RealStepOut["R"]>>;
type _stepCallParity = AssertTrue<ExactEqual<DeclaredStepOut, RealStepOut>>;

type _declarationsKeys = AssertTrue<SameKeys<RealSdk.Declarations, Declared.Declarations>>;
type _declarationsPathOptional = AssertTrue<
  ExactEqual<
    undefined extends Declared.Declarations["path"] ? true : false,
    undefined extends RealSdk.Declarations["path"] ? true : false
  >
>;
type _declarationsPathElement = AssertTrue<
  SameKeys<
    NonNullable<RealSdk.Declarations["path"]>[number],
    NonNullable<Declared.Declarations["path"]>[number]
  >
>;
type _declarationsRest = AssertTrue<
  ExactEqual<Omit<Declared.Declarations, "path">, Omit<RealSdk.Declarations, "path">>
>;

export type Checked = [
  _agentsApiKeys,
  _agentsApiMembers,
  _steerOptionKeys,
  _agentAskKeys,
  _agentAskTypes,
  _launchedKeys,
  _launchedTypes,
  _hostApiKeys,
  _hostApiMembers,
  _hostClaim,
  _measurePlan,
  _benchmarkPlanType,
  _steeredKeys,
  _steered,
  _promptPartsKeys,
  _promptParts,
  _childAskKeys,
  _childAsk,
  _issueRefKeys,
  _issueRef,
  _issueKeys,
  _issue,
  _inputStrategy,
  _outcomeContractKeys,
  _outcomeContract,
  _actionFactsKeys,
  _actionFacts,
  _actionProviderKeys,
  _actionProvider,
  _followUpKeys,
  _followUp,
  _stepMetaKeys,
  _stepMeta,
  _stepCall,
  _stepKeys,
  _stepRNotUnknownDeclared,
  _stepRNotUnknownReal,
  _stepCallParity,
  _declarationsKeys,
  _declarationsPathOptional,
  _declarationsPathElement,
  _declarationsRest,
];
`;

test("SDK_DECLARATIONS matches src/sdk.ts and src/agents.ts under the TypeScript compiler", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-sdk-parity-" });
      yield* fs.symlink(`${repoRoot}/node_modules`, path.join(dir, "node_modules"));
      yield* fs.writeFileString(path.join(dir, "collie.d.ts"), SDK_DECLARATIONS);
      yield* fs.writeFileString(path.join(dir, "check.ts"), PARITY_CHECK);
      yield* fs.writeFileString(
        path.join(dir, "tsconfig.json"),
        `{
  "compilerOptions": {
    "lib": ["ESNext"],
    "target": "ESNext",
    "module": "Preserve",
    "moduleResolution": "bundler",
    "types": ["bun-types"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "skipLibCheck": true,
    "verbatimModuleSyntax": true
  },
  "include": ["collie.d.ts", "check.ts", "${repoRoot}/src/markdown.d.ts"]
}
`,
      );
      const ran = yield* exec(
        [tsrsBin, "--noEmit", "--fast", "--project", path.join(dir, "tsconfig.json")],
        { cwd: repoRoot },
      );
      if (ran.exitCode !== 0) {
        throw new Error(`SDK_DECLARATIONS drift detected by tsrs:\n${ran.stdout}\n${ran.stderr}`);
      }
      expect(ran.exitCode).toBe(0);
    }).pipe(Effect.scoped),
  ));

test("every runtime value declared in SDK_DECLARATIONS is exported by the served collie module", () => {
  const collie = Option.getOrUndefined(
    Arr.findFirst(sdkModules(), ([name]) => name === "collie"),
  )?.[1];
  expect(collie).toBeDefined();
  const missing: Array<string> = [];
  for (const match of pipe(
    SDK_DECLARATIONS,
    Str.matchAll(/export (?:const|function|class) ([A-Za-z0-9_]+)\b/g),
  )) {
    const name = match[1] ?? "";
    if (name !== "" && collie !== undefined && !(name in collie)) {
      missing.push(name);
    }
  }
  expect(missing).toEqual([]);
});
