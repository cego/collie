import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { Cause, Config, Data, Effect, FileSystem, Layer, Path, Schedule, Schema } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

class UploadError extends Data.TaggedError("UploadError")<{ readonly message: string }> {}

const Release = Schema.Struct({
  id: Schema.Finite,
  tag_name: Schema.String,
  upload_url: Schema.String,
});
const Releases = Schema.Array(Release);
const Asset = Schema.Struct({
  id: Schema.Finite,
  name: Schema.String,
});
const Assets = Schema.Array(Asset);

const headersOf = (token: string, extra: Record<string, string> = {}) => ({
  Accept: "application/vnd.github+json",
  Authorization: `Bearer ${token}`,
  "X-GitHub-Api-Version": "2022-11-28",
  ...extra,
});

const getJson = <A>(url: string, token: string, schema: Schema.Codec<A, unknown, never, never>) =>
  HttpClientRequest.get(url).pipe(
    HttpClientRequest.setHeaders(headersOf(token)),
    HttpClient.execute,
    Effect.flatMap((response) =>
      Effect.gen(function* () {
        if (response.status < 200 || response.status >= 300) {
          return yield* new UploadError({ message: `GET ${url} failed with ${response.status}` });
        }
        return yield* response.json;
      }),
    ),
    Effect.flatMap((body) => Schema.decodeEffect(schema)(body)),
    Effect.mapError((cause) =>
      cause instanceof UploadError ? cause : new UploadError({ message: String(cause) }),
    ),
  );

const waitForRelease = (repo: string, tag: string, token: string) =>
  getJson(`https://api.github.com/repos/${repo}/releases?per_page=20`, token, Releases).pipe(
    Effect.flatMap((releases) => {
      const found = Option.getOrUndefined(Arr.findFirst(releases, (one) => one.tag_name === tag));
      return found === undefined
        ? Effect.fail(new UploadError({ message: `release ${tag} not created yet` }))
        : Effect.succeed(found);
    }),
    Effect.retry({ times: 180, schedule: Schedule.spaced("500 millis") }),
  );

const deleteExistingAsset = (repo: string, releaseId: number, name: string, token: string) =>
  getJson(
    `https://api.github.com/repos/${repo}/releases/${releaseId}/assets?per_page=100`,
    token,
    Assets,
  ).pipe(
    Effect.flatMap((assets) => {
      const found = Option.getOrUndefined(Arr.findFirst(assets, (one) => one.name === name));
      if (found === undefined) {
        return Effect.void;
      }
      return HttpClientRequest.delete(
        `https://api.github.com/repos/${repo}/releases/assets/${found.id}`,
      ).pipe(
        HttpClientRequest.setHeaders(headersOf(token)),
        HttpClient.execute,
        Effect.flatMap((response) =>
          (response.status >= 200 && response.status < 300) || response.status === 404
            ? Effect.void
            : Effect.fail(
                new UploadError({
                  message: `DELETE asset ${name} failed with ${response.status}`,
                }),
              ),
        ),
        Effect.mapError((cause) =>
          cause instanceof UploadError ? cause : new UploadError({ message: String(cause) }),
        ),
      );
    }),
  );

const uploadOne = (
  repo: string,
  releaseId: number,
  baseUploadUrl: string,
  file: string,
  token: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const name = path.basename(file);
    const bytes = yield* fs.readFile(file);
    const target = `${baseUploadUrl}?name=${encodeURIComponent(name)}`;
    const attempt = HttpClientRequest.post(target).pipe(
      HttpClientRequest.setHeaders(
        headersOf(token, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(bytes.byteLength),
        }),
      ),
      HttpClientRequest.setBody(HttpBody.uint8Array(bytes, "application/octet-stream")),
      HttpClient.execute,
      Effect.flatMap((response) => {
        if (response.status >= 200 && response.status < 300) {
          return Effect.void;
        }
        return response.text.pipe(
          Effect.flatMap((text) => {
            if (response.status === 422 && Str.includes("already_exists")(text)) {
              return deleteExistingAsset(repo, releaseId, name, token).pipe(
                Effect.andThen(
                  Effect.fail(new UploadError({ message: `replaced existing asset ${name}` })),
                ),
              );
            }
            return Effect.fail(
              new UploadError({
                message: `upload ${name} failed (${response.status}): ${text}`,
              }),
            );
          }),
        );
      }),
      Effect.mapError((cause) =>
        cause instanceof UploadError ? cause : new UploadError({ message: String(cause) }),
      ),
    );
    yield* attempt.pipe(Effect.retry({ times: 4, schedule: Schedule.exponential("500 millis") }));
    yield* Effect.log(`uploaded ${name}`);
  });

const program = Effect.gen(function* () {
  const [tag, ...files] = process.argv.slice(2);
  if (tag === undefined || files.length === 0) {
    return yield* new UploadError({
      message: "usage: bun run tools/release-upload.ts <tag> <file>...",
    });
  }
  const token = yield* Config.String("GH_TOKEN");
  const repo = yield* Config.String("GITHUB_REPOSITORY");
  const release = yield* waitForRelease(repo, tag, token);
  const baseUploadUrl = Str.replace(/\{[^}]*\}$/, "")(release.upload_url);
  yield* Effect.forEach(files, (file) => uploadOne(repo, release.id, baseUploadUrl, file, token), {
    concurrency: 8,
    discard: true,
  });
});

BunRuntime.runMain(
  program.pipe(
    Effect.tapCause((cause) => Effect.logError(Cause.pretty(cause))),
    Effect.provide(Layer.merge(FetchHttpClient.layer, BunServices.layer)),
  ),
  { disableErrorReporting: true },
);
