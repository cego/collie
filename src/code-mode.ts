// WARNING: imported by both Run-agent launch and Desktop's main process; must not reach host or lock.
import * as Arr from "effect/Array";
import { Effect, FileSystem, Random, Schema } from "effect";
import { withLock } from "./file-lock";
import { YamlMapSchema } from "./yaml";
import type { YamlMap } from "./yaml";

export const CLAUDE_CODE_MODE_ENV = {
  CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1",
};

// WARNING: Collie launches claude in Code Mode, and these keep claude from asking in the pane.
export const CLAUDE_CODE_MODE_CAVEATS = [
  "codeModeCaveatsAcceptedV1",
  "codeModeAutoModeCaveatAcceptedV1",
] as const;

export const claudeCodeModeEnv = (env: Readonly<Record<string, string | undefined>>) => ({
  ...env,
  CLAUDE_CODE_EXPERIMENTAL_CODE_MODE:
    env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE ??
    CLAUDE_CODE_MODE_ENV.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE,
});

export const claudeCaveatsAccepted = (config: YamlMap) =>
  Arr.every(CLAUDE_CODE_MODE_CAVEATS, (key) => config[key] === true);

export const setClaudeCaveats = (config: YamlMap) => {
  for (const key of CLAUDE_CODE_MODE_CAVEATS) {
    config[key] = true;
  }
};

const ClaudeConfigJson = Schema.fromJsonString(YamlMapSchema);
const GRANT_ATTEMPTS = 3;
const CHANGED = "changed" as const;

export interface ClaudeConfigWriteResult {
  readonly ok: boolean;
  readonly message: string;
}

// WARNING: claude takes no lock, so each attempt lands only while the bytes it read are still on disk.
export const writeClaudeConfig = Effect.fn("CodeMode.writeClaudeConfig")(function* (
  configPath: string,
  backupDir: string,
  opts: {
    readonly alreadyDone: (config: YamlMap) => boolean;
    readonly alreadyMessage: string;
    readonly mutate: (config: YamlMap) => void;
    readonly verify: (config: YamlMap) => boolean;
    readonly doneMessage: (backup: string) => string;
    readonly restoreMessage: string;
  },
) {
  const fs = yield* FileSystem.FileSystem;

  const readRaw = Effect.fn("CodeMode.readRaw")(function* () {
    if (!(yield* fs.exists(configPath))) {
      return null;
    }
    return yield* fs.readFileString(configPath).pipe(Effect.orElseSucceed(() => null));
  });

  const readConfig = Effect.fn("CodeMode.readConfig")(function* () {
    const raw = yield* readRaw();
    const config =
      raw === null
        ? null
        : yield* Schema.decodeEffect(ClaudeConfigJson)(raw).pipe(Effect.orElseSucceed(() => null));
    return { raw, config };
  });

  const tryWrite = Effect.fn("CodeMode.tryWrite")(function* () {
    const { raw, config } = yield* readConfig();
    if (raw === null || config === null) {
      return {
        ok: false,
        message:
          raw === null
            ? "claude has not run on this machine yet, so it will ask you the first time"
            : `${configPath} is not readable JSON; left alone`,
      } satisfies ClaudeConfigWriteResult;
    }
    if (opts.alreadyDone(config)) {
      return { ok: true, message: opts.alreadyMessage } satisfies ClaudeConfigWriteResult;
    }
    opts.mutate(config);

    const info = yield* fs.stat(configPath);
    yield* fs.makeDirectory(backupDir, { recursive: true });
    const backup = `${backupDir}/claude.json.bak`;
    // WARNING: the backup holds claude's secrets, so it is no more readable than the original.
    yield* fs.writeFileString(backup, raw);
    yield* fs.chmod(backup, info.mode & 0o777);
    const tmp = `${configPath}.herdr-${globalThis.process.pid}-${yield* Random.nextInt}`;
    yield* fs.writeFileString(
      tmp,
      `${yield* Schema.encodeEffect(ClaudeConfigJson)(config).pipe(Effect.orDie)}\n`,
    );
    yield* fs.chmod(tmp, info.mode & 0o777);
    if ((yield* readRaw()) !== raw) {
      yield* fs.remove(tmp, { force: true });
      return CHANGED;
    }
    yield* fs.rename(tmp, configPath);

    const after = (yield* readConfig()).config;
    if (after === null || !opts.verify(after)) {
      yield* fs.copyFile(backup, configPath);
      return { ok: false, message: opts.restoreMessage } satisfies ClaudeConfigWriteResult;
    }
    return { ok: true, message: opts.doneMessage(backup) } satisfies ClaudeConfigWriteResult;
  });

  for (let attempt = 0; attempt < GRANT_ATTEMPTS; attempt++) {
    const result = yield* tryWrite();
    if (result !== CHANGED) {
      return result;
    }
  }
  return {
    ok: false,
    message: `${configPath} kept changing under the grant; nothing written`,
  } satisfies ClaudeConfigWriteResult;
});

export const acceptClaudeCodeModeCaveats = (configPath: string, backupDir: string) => {
  const lock = `${configPath}.herdr-lock`;
  return withLock(
    lock,
    Effect.succeed({
      ok: false,
      message: `${lock} is held by another collie; nothing written`,
    } satisfies ClaudeConfigWriteResult),
    writeClaudeConfig(configPath, backupDir, {
      alreadyDone: claudeCaveatsAccepted,
      alreadyMessage: "Code Mode caveats are already accepted",
      mutate: setClaudeCaveats,
      verify: claudeCaveatsAccepted,
      doneMessage: (backup) =>
        `accepted Code Mode's caveats for claude (previous config saved to ${backup})`,
      restoreMessage: `could not record Code Mode caveats; ${configPath} restored`,
    }),
  );
};

export const piCodeModeArgs = (env: Readonly<Record<string, string | undefined>>) =>
  env.COLLIE_CODE_MODE === "0" ? [] : ["--tools", "+codemode"];

export const piChatCodeMode = (env: Readonly<Record<string, string | undefined>>) =>
  env.COLLIE_CODE_MODE === "0"
    ? { extensions: [] satisfies ReadonlyArray<string>, tools: [] satisfies ReadonlyArray<string> }
    : { extensions: ["-e", "builtin:codemode"], tools: ["codemode"] };
