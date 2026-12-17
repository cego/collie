import * as Arr from "effect/Array";
import { Effect, FileSystem, Option, Schema } from "effect";

export const COLLIE_AGY_AUTO_ALLOW: ReadonlyArray<string> = [
  "mcp(collie/*)",
  "command(find)",
  "command(cat)",
  "command(head)",
  "command(tail)",
  "command(ls)",
  "command(wc)",
  "command(file)",
  "command(stat)",
  "command(which)",
  "command(type)",
  "command(tree)",
  "command(du)",
  "command(df)",
  "command(pwd)",
  "command(env)",
  "command(printenv)",
  "command(echo)",
  "command(rg)",
  "command(grep)",
  "command(sed)",
  "command(awk)",
  "command(sort)",
  "command(uniq)",
  "command(cut)",
  "command(tr)",
  "command(jq)",
  "command(yq)",
  "command(diff)",
  "command(readlink)",
  "command(realpath)",
  "command(basename)",
  "command(dirname)",
  "command(xargs)",
  "command(tee)",
  "command(mkdir)",
  "command(cp)",
  "command(mv)",
  "command(touch)",
  "command(chmod)",
  "command(mktemp)",
  "command(git)",
  "command(glab)",
  "command(gh)",
  "command(collie)",
  "command(herdr)",
  "command(hc)",
  "command(bun)",
  "command(npm)",
  "command(npx)",
  "command(pnpm)",
  "command(yarn)",
  "command(node)",
  "command(tsx)",
  "command(tsc)",
  "command(tsrs)",
  "command(oxlint)",
  "command(oxfmt)",
  "command(vitest)",
  "command(playwright)",
  "command(cargo)",
  "command(rustc)",
  "command(rustup)",
  "command(go)",
  "command(python3)",
  "command(pytest)",
  "command(uv)",
  "command(php)",
  "command(composer)",
  "command(make)",
  "command(mise)",
  "command(sh)",
  "command(bash)",
  "command(kubectl)",
  "command(helm)",
  "command(minikube)",
  "command(docker)",
];

const AgySettingsSchema = Schema.fromJsonString(
  Schema.Struct({
    agentMode: Schema.optionalKey(Schema.String),
    toolPermission: Schema.optionalKey(Schema.String),
    permissions: Schema.optionalKey(
      Schema.Struct({
        disableBypassPermissionsMode: Schema.optionalKey(Schema.String),
        allow: Schema.optionalKey(Schema.Array(Schema.String)),
        deny: Schema.optionalKey(Schema.Array(Schema.String)),
        ask: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  }),
);
const decodeAgySettings = Schema.decodeUnknownOption(AgySettingsSchema);

// WARNING: Organisation policies or user auto-mode config forbid bypass, so Collie falls back cleanly to --mode auto.
export const agyForbidsBypass = Effect.fn("Antigravity.forbidsBypass")(function* (
  home: string,
  managedDir = "/etc/antigravity",
) {
  const fs = yield* FileSystem.FileSystem;
  const managedFile = `${managedDir}/managed-settings.json`;
  const managedText = yield* fs.readFileString(managedFile).pipe(Effect.orElseSucceed(() => ""));
  const managed = decodeAgySettings(managedText);
  if (
    Option.isSome(managed) &&
    (managed.value.permissions?.disableBypassPermissionsMode === "disable" ||
      managed.value.agentMode === "auto" ||
      managed.value.toolPermission === "request-review" ||
      managed.value.toolPermission === "proceed-in-sandbox")
  ) {
    return true;
  }
  const userFile = `${home}/.gemini/antigravity-cli/settings.json`;
  const userText = yield* fs.readFileString(userFile).pipe(Effect.orElseSucceed(() => ""));
  const user = decodeAgySettings(userText);
  if (Option.isNone(user)) {
    return false;
  }
  return (
    user.value.permissions?.disableBypassPermissionsMode === "disable" ||
    user.value.agentMode === "auto" ||
    user.value.toolPermission === "request-review" ||
    user.value.toolPermission === "proceed-in-sandbox"
  );
});

export const agyAutoSettings = Effect.fn("Antigravity.autoSettings")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const userFile = `${home}/.gemini/antigravity-cli/settings.json`;
  const userText = yield* fs.readFileString(userFile).pipe(Effect.orElseSucceed(() => ""));
  const user = decodeAgySettings(userText);
  const existing = Option.isSome(user) ? user.value.permissions : undefined;
  const allow = Arr.dedupe([...(existing?.allow ?? []), ...COLLIE_AGY_AUTO_ALLOW]);
  return {
    permissions: {
      allow,
      ...(existing?.deny !== undefined && { deny: existing.deny }),
      ...(existing?.ask !== undefined && { ask: existing.ask }),
    },
  };
});
