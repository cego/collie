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
type AssertNotNever<T> = [T] extends [never] ? false : true;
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

type NormalizeService<R> = R extends Declared.Run | RealSdk.Run
  ? "collie/Run"
  : R extends Declared.Host | RealSdk.Host
    ? "collie/Host"
    : R;

type NormalizeStep<S> = S extends {
  readonly meta: infer M;
  (work: Effect.Effect<string, number, never>, place?: infer P): Effect.Effect<infer A, infer E, infer R>;
}
  ? {
      readonly props: { readonly [K in keyof S]: S[K] };
      readonly meta: M;
      readonly place: P;
      readonly A: A;
      readonly E: E;
      readonly R: NormalizeService<R>;
    }
  : never;

type NormalizePath<P> = P extends ReadonlyArray<infer S>
  ? ReadonlyArray<NormalizeStep<S>>
  : P;

type NormalizeDeclarations<D extends { readonly path?: unknown }> = Omit<D, "path"> & {
  readonly path?: NormalizePath<D["path"]>;
};
type NormalizeTaggedError<E> = E extends { readonly _tag: "WorkflowError"; readonly reason: infer R }
  ? { readonly _tag: "WorkflowError"; readonly reason: R }
  : E extends { readonly _tag: "AgentUncertain"; readonly operation: infer O; readonly reason: infer R }
    ? { readonly _tag: "AgentUncertain"; readonly operation: O; readonly reason: R }
    : E extends { readonly _tag: "AgentParked"; readonly operation: infer O; readonly reason: infer R }
      ? { readonly _tag: "AgentParked"; readonly operation: O; readonly reason: R }
      : E;

type NormalizeReturn<T> = T extends Effect.Effect<infer A, infer E, infer R>
  ? { readonly A: A; readonly E: NormalizeTaggedError<E>; readonly R: R }
  : T;

type MethodParity<
  RealFn extends (...args: never[]) => unknown,
  DeclaredFn extends (...args: never[]) => unknown,
> = [
  AssignableBothWays<Parameters<DeclaredFn>, Parameters<RealFn>>,
  AssignableBothWays<NormalizeReturn<ReturnType<DeclaredFn>>, NormalizeReturn<ReturnType<RealFn>>>,
] extends [true, true]
  ? true
  : {
      readonly params: AssignableBothWays<Parameters<DeclaredFn>, Parameters<RealFn>>;
      readonly returns: AssignableBothWays<
        NormalizeReturn<ReturnType<DeclaredFn>>,
        NormalizeReturn<ReturnType<RealFn>>
      >;
    };

// 1. AgentsApi methods declared in SDK_DECLARATIONS match src/agents.ts
type _revive = AssertTrue<MethodParity<RealAgents.AgentsApi["revive"], Declared.AgentsApi["revive"]>>;
type _collect = AssertTrue<MethodParity<RealAgents.AgentsApi["collect"], Declared.AgentsApi["collect"]>>;
type _halt = AssertTrue<MethodParity<RealAgents.AgentsApi["halt"], Declared.AgentsApi["halt"]>>;
type _launch = AssertTrue<MethodParity<RealAgents.AgentsApi["launch"], Declared.AgentsApi["launch"]>>;
type _repair = AssertTrue<MethodParity<RealAgents.AgentsApi["repair"], Declared.AgentsApi["repair"]>>;
type _steer = AssertTrue<MethodParity<RealAgents.AgentsApi["steer"], Declared.AgentsApi["steer"]>>;
type _steerOptionKeys = AssertTrue<
  SameKeys<Parameters<RealAgents.AgentsApi["steer"]>[0], Parameters<Declared.AgentsApi["steer"]>[0]>
>;
type _outputFor = AssertTrue<MethodParity<RealAgents.AgentsApi["outputFor"], Declared.AgentsApi["outputFor"]>>;
type _skills = AssertTrue<MethodParity<RealAgents.AgentsApi["skills"], Declared.AgentsApi["skills"]>>;
type _askRoute = AssertTrue<MethodParity<RealAgents.AgentsApi["askRoute"], Declared.AgentsApi["askRoute"]>>;
type _lastLaunch = AssertTrue<MethodParity<RealAgents.AgentsApi["lastLaunch"], Declared.AgentsApi["lastLaunch"]>>;
type _handOff = AssertTrue<MethodParity<RealAgents.AgentsApi["handOff"], Declared.AgentsApi["handOff"]>>;
type _pollMs = AssertTrue<AssignableBothWays<Declared.AgentsApi["pollMs"], RealAgents.AgentsApi["pollMs"]>>;

// 2. AgentAsk and Launched have exact key and type parity with src/agents.ts
type _agentAskKeys = AssertTrue<SameKeys<RealAgents.AgentAsk, Declared.AgentAsk>>;
type _agentAskTypes = AssertTrue<AssignableBothWays<Declared.AgentAsk, RealAgents.AgentAsk>>;
type _launchedKeys = AssertTrue<SameKeys<RealAgents.Launched, Declared.Launched>>;
type _launchedTypes = AssertTrue<AssignableBothWays<Declared.Launched, RealAgents.Launched>>;

// 3. HostApi.measure and BenchmarkPlan align with src/sdk.ts
type _measure = AssertTrue<MethodParity<RealSdk.HostApi["measure"], Declared.HostApi["measure"]>>;
type _measurePlan = AssertTrue<
  AssignableBothWays<
    Parameters<Declared.HostApi["measure"]>[0]["plan"],
    typeof RealSdk.BenchmarkPlan.Encoded
  >
>;
type _benchmarkPlanType = AssertTrue<AssignableBothWays<Declared.BenchmarkPlan, RealSdk.BenchmarkPlan>>;

// 4. Declarations (including path, outcome, actions, hints) match src/sdk.ts
type _inputStrategy = AssertTrue<
  AssignableBothWays<Declared.InputStrategy, RealDefinitions.InputStrategy>
>;
type _outcomeContract = AssertTrue<
  AssignableBothWays<Declared.OutcomeContract, RealSdk.OutcomeContract>
>;
type _actionProvider = AssertTrue<
  AssignableBothWays<Declared.ActionProvider, RealSdk.ActionProvider>
>;
type _stepMeta = AssertTrue<AssignableBothWays<Declared.StepMeta, RealSdk.StepMeta>>;
type _stepCall = AssertTrue<AssignableBothWays<Declared.StepCall, RealSdk.StepCall>>;
type _stepNormalizedDeclared = AssertTrue<AssertNotNever<NormalizeStep<Declared.Step>>>;
type _stepNormalizedReal = AssertTrue<AssertNotNever<NormalizeStep<RealSdk.Step>>>;
type _declarationsKeys = AssertTrue<SameKeys<RealSdk.Declarations, Declared.Declarations>>;
type _declarationsAll = AssertTrue<
  AssignableBothWays<
    NormalizeDeclarations<Declared.Declarations>,
    NormalizeDeclarations<RealSdk.Declarations>
  >
>;

export type Checked = [
  _revive,
  _collect,
  _halt,
  _launch,
  _repair,
  _steer,
  _steerOptionKeys,
  _outputFor,
  _skills,
  _askRoute,
  _lastLaunch,
  _handOff,
  _pollMs,
  _agentAskKeys,
  _agentAskTypes,
  _launchedKeys,
  _launchedTypes,
  _measure,
  _measurePlan,
  _benchmarkPlanType,
  _inputStrategy,
  _outcomeContract,
  _actionProvider,
  _stepMeta,
  _stepCall,
  _stepNormalizedDeclared,
  _stepNormalizedReal,
  _declarationsKeys,
  _declarationsAll,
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
