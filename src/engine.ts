import { Effect, Layer } from "effect";
import type { Context, Duration } from "effect";
import type { ConfigError } from "effect/Config";
import type * as Reactivity from "effect/reactivity/Reactivity";
import type * as SqlClient from "effect/sql/SqlClient";
import { HOLD, STOP } from "./controls";
import type { Host } from "./sdk";
import type { UsageReading } from "./usage-model";
import { forgeHttpLayer } from "./forge/http";
import type { ForgeHttp } from "./forge/http";
import type { Notifier } from "./notify";
import type { Oversight } from "./oversight";
import { recordsLayer } from "./records";
import type { Records } from "./records";
import { ModuleRevisions, RevisionRows } from "./module-revisions";
import { Steered } from "./delivery-queue";
import { storeLayer } from "./store";
import type { Store } from "./store";
import type { Herdr } from "./herdr";
import type { PluginEnv } from "./env";
import type { slackApi } from "./slack";
import type { PlatformServices } from "./platform";
import type * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import type * as MessageStorage from "effect/cluster/MessageStorage";
import { hostLayer } from "./engine-host";
import type {
  Herd,
  Reliance,
  RemoteManagerLogger,
  RemoteProjectLookup,
  Toast,
} from "./engine-host";
import { engineLayer } from "./engine-registry";

export { HOLD, STOP };
export { Steered };
export {
  EntryError,
  ToolchainError,
  sdkModules,
  TOOLCHAIN,
  SDK_DECLARATIONS,
  declaredByModule,
  installSdk,
  loadEntry,
  revisionOf,
  stageGeneration,
  clearGenerations,
  runDir,
  RunStatus,
  terminalStatus,
  pollStatus,
  TOOLCHAIN_NAMES,
  provisionToolchain,
  refreshToolchain,
  typecheckEntries,
  typecheckEntry,
} from "./engine-sdk";
export {
  PARKED,
  PARK_CAUSE,
  AWAITING,
  USAGE,
  AWAITED,
  UsageWaitSchema,
  evidenceDir,
  checkoutRefusedFile,
  freezeApproved,
  Reliance,
  Executions,
  handOverClaim,
  keepTarget,
  PinnedPublishHead,
  hostLayer,
} from "./engine-host";
export type {
  RemoteProjectResult,
  RemoteProjectLookup,
  RemoteManagerLogger,
  Toast,
  Herd,
  Generation,
} from "./engine-host";
export {
  REFUSED_INPUT,
  NEEDS_INPUT,
  inputConnectionForges,
  resolveConnectionIds,
  engineLayer,
  forgetExecution,
  nextRegistrationName,
  answerDecision,
  GIVEN,
  TYPED,
  INFERRED,
  settleInput,
  owesReport,
  OpenDecision,
  RunView,
  Registrations,
  Registry,
  registryLayer,
  detachSpan,
} from "./engine-registry";
export type {
  Given,
  Settled,
  KeptViews,
  HostServices,
  Tending,
  Graced,
  RegistryApi,
  StartOptions,
  Admitted,
  CrashPoint,
  Locate,
  RegistryOptions,
} from "./engine-registry";

// WARNING: one SQLite client and one Store sit behind all three, never a second connection.
export const foundationLayer: (options: {
  readonly dir: string;
  readonly userDir?: string;
  readonly toast?: Toast;
  readonly slack?: typeof slackApi;
  readonly herd?: Herd;
  readonly readings?: Effect.Effect<ReadonlyArray<UsageReading>>;
  readonly messagePoll?: Duration.Input | undefined;
  readonly terminationTimeout?: Duration.Input | undefined;
  readonly placing?: { readonly herdr: Herdr; readonly env: PluginEnv };
  readonly productionPoll?: Duration.Input;
  readonly issuePrivacyBudget?: Duration.Input;
  readonly reviewPoll?: Duration.Input;
  readonly remoteProject?: RemoteProjectLookup;
  readonly remoteManagerLog?: RemoteManagerLogger;
  readonly writer?: Context.Context<SqlClient.SqlClient | Reactivity.Reactivity>;
}) => Layer.Layer<
  | Host
  | Notifier
  | Oversight
  | Reliance
  | Store
  | Records
  | WorkflowEngine.WorkflowEngine
  | MessageStorage.MessageStorage
  | SqlClient.SqlClient
  | Reactivity.Reactivity
  | ForgeHttp,
  ConfigError,
  PlatformServices
> = (options) =>
  hostLayer(options).pipe(
    Layer.provideMerge(keptRevisions),
    Layer.provideMerge(
      recordsLayer.pipe(
        Layer.provideMerge(storeLayer(options.dir).pipe(Layer.provideMerge(engineLayer(options)))),
      ),
    ),
    Layer.provideMerge(forgeHttpLayer),
  );

const keptRevisions = Layer.effect(RevisionRows)(
  ModuleRevisions.use((rows) => Effect.succeed({ rows, synced: false })),
);
