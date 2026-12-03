import * as Arr from "effect/Array";
import type { PlatformServices } from "./platform";
import type { Duration } from "effect";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Ref,
  Schedule,
  Schema,
  flow,
  Result,
} from "effect";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import manifest from "../package.json";
import { currentEnv } from "./env";
import { shell } from "./mr";
import { isJsonObject } from "./schema";
import type { JsonObject } from "./schema";
import { callTool, SUBMIT, TOOLS } from "./tools";
import { ROLE_TOOLS } from "./toolkit";

// WARNING: Nothing may write stdout but the protocol: a stray line is a framing error.
export const serveMcp = Effect.fn("Mcp.serve")(
  function* () {
    const env = yield* currentEnv;
    const services = yield* Effect.context<PlatformServices>();
    const server = yield* McpServer.McpServer;
    const answer = yield* answering({
      binary: process.execPath,
      direct: (name, input) => callTool(env, name, input).pipe(Effect.provideContext(services)),
      rebuilt: (name, input) =>
        rebuiltAnswer(process.execPath, env.cwd, name, input).pipe(Effect.provideContext(services)),
    });
    const role = env.raw.COLLIE_TOOLS_ROLE;
    const offered = role === undefined ? undefined : ROLE_TOOLS.get(role);
    const unlisted = yield* Layer.build(
      McpServer.visibility(({ method }) => Effect.succeed(method !== "tools/list")).layer,
    );
    // WARNING: Not McpServer.toolkit: it answers in JSON and protocol errors, not sentences.
    const submits = env.raw.COLLIE_OUTPUT_SUBMIT === "tool";
    for (const tool of submits ? [...TOOLS, SUBMIT] : TOOLS) {
      const listed =
        tool === SUBMIT || offered === undefined || Arr.some(offered, (name) => name === tool.name);
      const descriptor = yield* Schema.decodeUnknownEffect(McpSchema.Tool)({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        // WARNING: A tool that settles news or carries out an instruction must not claim readOnlyHint.
        annotations: { readOnlyHint: tool.readOnly },
      });
      yield* server.addTool({
        tool: descriptor,
        annotations: Context.empty(),
        services: listed ? undefined : unlisted,
        handle: (input) =>
          !listed
            ? Effect.fail(
                new McpSchema.InvalidParams({
                  message: `${tool.name} is not among the ${role}'s Collie tools under role_tools: role. \`collie tools call ${tool.name}\` reaches it.`,
                }),
              )
            : answer(tool.name, isJsonObject(input) ? input : {}).pipe(
                Effect.map(
                  (text) => new McpSchema.CallToolResult({ content: [{ type: "text", text }] }),
                ),
              ),
      });
    }
    return yield* Effect.never;
  },
  Effect.provide(
    McpServer.layerStdio({
      name: "collie",
      version: manifest.version,
      protocols: [McpProtocol.v2025_11_25],
      onStdinEnd: "interrupt",
    }),
  ),
  Effect.provideService(Logger.LogToStderr, true),
  // WARNING: Native stdio interrupts its owner at EOF: end cleanly, not as exit 130.
  Effect.forkScoped,
  Effect.flatMap(Fiber.await),
  Effect.flatMap((exit) =>
    Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? Effect.void : exit,
  ),
  Effect.scoped,
);

// WARNING: After an upgrade the binary on disk answers; tool names stay this build's until reconnect.
export const answering = Effect.fn("Mcp.answering")(function* <R>(opts: {
  readonly binary: string;
  readonly every?: Duration.Input;
  readonly direct: (name: string, input: JsonObject) => Effect.Effect<string, never, R>;
  readonly rebuilt: (name: string, input: JsonObject) => Effect.Effect<string, never, R>;
}) {
  const replaced = yield* Ref.make(false);
  const watching = yield* Deferred.make<void>();
  yield* Effect.forkScoped(
    replacedOnDisk(opts.binary, opts.every).pipe(
      Effect.tap(() => Deferred.succeed(watching, undefined)),
      Effect.flatten,
      Effect.andThen(Ref.set(replaced, true)),
    ),
  );
  // WARNING: Read the binary before answering, or a rename over it is never seen.
  return (name: string, input: JsonObject) =>
    Deferred.await(watching).pipe(
      Effect.andThen(Ref.get(replaced)),
      Effect.flatMap((now) => (now ? opts.rebuilt(name, input) : opts.direct(name, input))),
    );
});

const Answered = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ ok: Schema.Literal(true), data: Schema.Struct({ text: Schema.String }) }),
    Schema.Struct({
      ok: Schema.Literal(false),
      error: Schema.Struct({ message: Schema.String }),
    }),
  ]),
);
const encodeInput = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.JsonObject)),
  Result.getOrThrow,
);

export const rebuiltAnswer = (binary: string, cwd: string, name: string, input: JsonObject) =>
  shell(binary, ["--json", "tools", "call", name, "--input", encodeInput(input)], cwd).pipe(
    Effect.flatMap((ran) => Schema.decodeEffect(Answered)(ran.stdout)),
    Effect.map((answered) =>
      answered.ok ? answered.data.text : `Collie could not answer: ${answered.error.message}`,
    ),
    Effect.orElseSucceed(
      () => "Collie could not answer: the upgraded binary gave no answer. Reconnect with /mcp.",
    ),
  );

// WARNING: an upgrade renames a new file over the old, so compare the inode, never the path.
export const replacedOnDisk = (file: string, every: Duration.Input = "2 seconds") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const inode = fs.stat(file).pipe(
      Effect.map((info) => Option.getOrNull(info.ino)),
      Effect.orElseSucceed(() => null),
    );
    const start = yield* inode;
    if (start === null) {
      return yield* Effect.succeed(Effect.never);
    }
    return yield* Effect.succeed(
      inode.pipe(
        Effect.repeat({
          schedule: Schedule.spaced(every),
          until: (now) => now !== null && now !== start,
        }),
        Effect.asVoid,
      ),
    );
  });
