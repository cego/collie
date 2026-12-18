import { expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Path } from "effect";
import type { Scope } from "effect";
import { isWebUrl, urlScheme, webUrl } from "../desktop/src/bun/url";
import { linkHandlers, openerArgv } from "../desktop/src/bun/links";
import type { LinkDeps } from "../desktop/src/bun/links";

test("the URL validator recognizes schemes and allows only http and https", () => {
  expect(urlScheme("http://example.test/")).toBe("http:");
  expect(urlScheme("https://example.test/a?b=c#d")).toBe("https:");
  expect(urlScheme("custom://open")).toBe("custom:");
  expect(urlScheme("/etc/passwd")).toBeNull();
  for (const url of ["http://example.test/", "https://example.test/a?b=c#d"]) {
    expect(isWebUrl(url)).toBe(true);
  }
  for (const url of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "smb://server/share",
    "custom://open",
    "ssh://host",
    "mailto:person@example.test",
    "/etc/passwd",
    "",
  ]) {
    expect(isWebUrl(url)).toBe(false);
  }
});

test("the URL validator rejects whitespace, controls and non-http(s):// forms", () => {
  for (const url of [
    " http://example.test/",
    "http://example.test/ ",
    "http://example.test/\n",
    "http://example.test/\tpath",
    "http://example.test/\u0000",
    "http:/etc/passwd",
    "https:example.test",
    String.raw`http:\\example.test`,
  ]) {
    expect(isWebUrl(url)).toBe(false);
    expect(webUrl(url)).toBeNull();
  }
  expect(webUrl("HTTP://Example.TEST:80/a/../b")).toBe("http://example.test/b");
});

type Recorded = {
  readonly spawns: Array<{ readonly argv: ReadonlyArray<string>; readonly detached: boolean }>;
  readonly external: Array<string>;
  readonly window: Array<string>;
};

const recorded: () => Recorded = () => ({ spawns: [], external: [], window: [] });

const deps: (
  calls: Recorded,
  options?: {
    readonly which?: string | null;
    readonly evidenceDir?: string;
    readonly appWindow?: ReadonlyArray<string> | null;
  },
) => LinkDeps = (calls, options = {}) => ({
  opener: "xdg-open",
  which: () => (options.which === undefined ? "/usr/bin/xdg-open" : options.which),
  spawn: (argv, detached) => {
    calls.spawns.push({ argv, detached });
  },
  external: (url) => {
    calls.external.push(url);
  },
  appWindow: (url) => {
    calls.window.push(url);
    return Effect.succeed(options.appWindow ?? null);
  },
  evidenceDir: options.evidenceDir,
});

const run: <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) => Promise<A> = (effect) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(BunServices.layer)));

test("openUrl allows http and https and rejects file, javascript, data, smb and custom schemes", () =>
  run(
    Effect.gen(function* () {
      const calls = recorded();
      const links = linkHandlers(deps(calls));
      for (const url of ["http://example.test/", "https://example.test/a"]) {
        expect(yield* links.openUrl(url)).toBe(true);
      }
      expect(calls.spawns).toEqual([
        { argv: ["xdg-open", "http://example.test/"], detached: false },
        { argv: ["xdg-open", "https://example.test/a"], detached: false },
      ]);
      for (const url of [
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "smb://server/share",
        "custom://open",
        "-uhoh",
      ]) {
        expect(yield* links.openUrl(url)).toBe(false);
      }
      expect(calls.spawns).toHaveLength(2);
      expect(calls.external).toEqual([]);
    }),
  ));

test("openUrl rejects whitespace and single-slash forms and forwards the canonical URL", () =>
  run(
    Effect.gen(function* () {
      const calls = recorded();
      const links = linkHandlers(deps(calls));
      for (const url of [
        " https://example.test/",
        "https://example.test/ ",
        "https://example.test/\tpath",
        "http:/etc/passwd",
        "https:example.test",
      ]) {
        expect(yield* links.openUrl(url)).toBe(false);
      }
      expect(yield* links.openUrl("HTTP://Example.TEST:80/a/../b")).toBe(true);
      expect(calls.spawns).toEqual([
        { argv: ["xdg-open", "http://example.test/b"], detached: false },
      ]);
      expect(calls.external).toEqual([]);
    }),
  ));

test("openUrl falls back to the platform opener only for allowed URLs", () =>
  run(
    Effect.gen(function* () {
      const calls = recorded();
      const links = linkHandlers(deps(calls, { which: null }));
      expect(yield* links.openUrl("https://example.test/")).toBe(true);
      expect(yield* links.openUrl("file:///etc/passwd")).toBe(false);
      expect(calls.external).toEqual(["https://example.test/"]);
    }),
  ));

test("an OS opener never receives a target that could be an option", () => {
  expect(openerArgv("xdg-open", "https://example.test/")).toEqual([
    "xdg-open",
    "https://example.test/",
  ]);
  expect(openerArgv("xdg-open", "--help")).toBeNull();
  expect(openerArgv("open", "-a")).toBeNull();
});

test("openLink opens http and https links and rejects unsafe schemes", () =>
  run(
    Effect.gen(function* () {
      const calls = recorded();
      const links = linkHandlers(deps(calls));
      expect(yield* links.openLink("https://example.test/")).toBe(true);
      for (const url of [
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,hi",
        "smb://server/share",
        "custom://open",
      ]) {
        expect(yield* links.openLink(url)).toBe(false);
      }
      expect(calls.window).toEqual(["https://example.test/"]);
      expect(calls.spawns).toEqual([
        { argv: ["xdg-open", "https://example.test/"], detached: false },
      ]);
    }),
  ));

test("openLink forwards only canonical web URLs to appWindow and the opener", () =>
  run(
    Effect.gen(function* () {
      const calls = recorded();
      const links = linkHandlers(deps(calls));
      for (const url of [" https://example.test/", "https://example.test/ ", "http:/etc/passwd"]) {
        expect(yield* links.openLink(url)).toBe(false);
      }
      expect(yield* links.openLink("HTTPS://Example.TEST:443/a/../b")).toBe(true);
      expect(calls.window).toEqual(["https://example.test/b"]);
      expect(calls.spawns).toEqual([
        { argv: ["xdg-open", "https://example.test/b"], detached: false },
      ]);
    }),
  ));

test("openLink uses a browser app window for an allowed web link", () =>
  run(
    Effect.gen(function* () {
      const calls = recorded();
      const links = linkHandlers(
        deps(calls, { appWindow: ["chromium", "--app=https://example.test/"] }),
      );
      expect(yield* links.openLink("https://example.test/")).toBe(true);
      expect(calls.spawns).toEqual([
        { argv: ["chromium", "--app=https://example.test/"], detached: true },
      ]);
    }),
  ));

test("openLink opens a regular file inside the private evidence directory", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-evidence-" });
      yield* fs.chmod(root, 0o700);
      const file = path.join(root, "my report.html");
      yield* fs.writeFileString(file, "<h1>report</h1>");
      const canonicalRoot = yield* fs.realPath(root);
      const canonicalFile = yield* fs.realPath(file);
      const calls = recorded();
      const links = linkHandlers(deps(calls, { evidenceDir: root }));
      const url = `file://${encodeURI(canonicalFile)}`;
      expect(yield* links.openLink(url)).toBe(true);
      expect(calls.spawns).toEqual([
        {
          argv: ["xdg-open", `file://${encodeURI(canonicalFile)}`],
          detached: false,
        },
      ]);
      expect(canonicalFile).toBe(`${canonicalRoot}/my report.html`);
    }),
  ));

test("openLink rejects file URLs outside the evidence directory, traversal and symlink escapes", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "collie-evidence-parent-" });
      const root = path.join(parent, "evidence");
      const outside = path.join(parent, "outside.txt");
      yield* fs.makeDirectory(root, { mode: 0o700 });
      yield* fs.chmod(root, 0o700);
      yield* fs.writeFileString(outside, "secret");
      const inside = path.join(root, "inside.txt");
      yield* fs.writeFileString(inside, "ok");
      const directory = path.join(root, "directory");
      yield* fs.makeDirectory(directory, { mode: 0o700 });
      const escaping = path.join(root, "escaping.txt");
      yield* fs.symlink(outside, escaping);
      const traversal = `${root}/../outside.txt`;
      const calls = recorded();
      const links = linkHandlers(deps(calls, { evidenceDir: root }));
      for (const url of [
        `file://${encodeURI(outside)}`,
        `file://${encodeURI(traversal)}`,
        `file://${encodeURI(escaping)}`,
        `file://${encodeURI(directory)}`,
      ]) {
        expect(yield* links.openLink(url)).toBe(false);
      }
      expect(calls.spawns).toEqual([]);
      const canonicalInside = yield* fs.realPath(inside);
      expect(yield* links.openLink(`file://${encodeURI(inside)}`)).toBe(true);
      expect(calls.spawns).toEqual([
        { argv: ["xdg-open", `file://${encodeURI(canonicalInside)}`], detached: false },
      ]);
    }),
  ));

test("openLink rejects file URLs when the evidence directory is missing or not private", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-evidence-open-" });
      const file = path.join(root, "report.html");
      yield* fs.writeFileString(file, "report");
      const url = `file://${encodeURI(file)}`;
      const absent = recorded();
      expect(yield* linkHandlers(deps(absent)).openLink(url)).toBe(false);
      expect(absent.spawns).toEqual([]);
      yield* fs.chmod(root, 0o755);
      const exposed = recorded();
      expect(yield* linkHandlers(deps(exposed, { evidenceDir: root })).openLink(url)).toBe(false);
      expect(exposed.spawns).toEqual([]);
    }),
  ));

test("openLink rejects file URLs when the evidence directory is empty or relative", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-evidence-relative-" });
      yield* fs.chmod(root, 0o700);
      const file = path.join(root, "report.html");
      yield* fs.writeFileString(file, "report");
      const url = `file://${encodeURI(file)}`;
      const original = process.cwd();
      process.chdir(root);
      try {
        for (const evidenceDir of ["", "."]) {
          const calls = recorded();
          expect(yield* linkHandlers(deps(calls, { evidenceDir })).openLink(url)).toBe(false);
          expect(calls.spawns).toEqual([]);
        }
      } finally {
        process.chdir(original);
      }
    }),
  ));

test("openLink returns the same result through the platform opener when no opener command exists", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-evidence-external-" });
      yield* fs.chmod(root, 0o700);
      const file = path.join(root, "report.html");
      yield* fs.writeFileString(file, "report");
      const canonicalFile = yield* fs.realPath(file);
      const calls = recorded();
      const links = linkHandlers(deps(calls, { which: null, evidenceDir: root }));
      const canonicalUrl = `file://${encodeURI(canonicalFile)}`;
      expect(yield* links.openLink(`file://${encodeURI(file)}`)).toBe(true);
      expect(calls.external).toEqual([canonicalUrl]);
      expect(calls.spawns).toEqual([]);
    }),
  ));

test("the app window resolver is never called for a disallowed link", () =>
  run(
    Effect.gen(function* () {
      const calls = recorded();
      const links = linkHandlers(
        deps(calls, { appWindow: ["chromium", "--app=file:///etc/passwd"] }),
      );
      expect(yield* links.openLink("file:///etc/passwd")).toBe(false);
      expect(calls.window).toEqual([]);
      expect(calls.spawns).toEqual([]);
    }),
  ));
