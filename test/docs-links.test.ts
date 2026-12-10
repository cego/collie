import * as Str from "effect/String";
import * as Arr from "effect/Array";
import { pipe } from "effect/Function";
import { Effect, FileSystem } from "effect";
import { expect, test } from "bun:test";
import { runEffect } from "./support/effect";

const ROOT = `${import.meta.dir}/..`;
const SKIP = new Set(["plans", "desktop/vendor", "desktop/target", "desktop/dist"]);
const FILES = new Bun.Glob("*");
const DIRECTORIES = new Bun.Glob("*/");

const filesBelow: (dir: string) => ReadonlyArray<string> = (dir) => {
  const cwd = `${ROOT}/${dir}`;
  const relative = (name: string) => (dir === "" ? name : `${dir}/${name}`);
  const directories = [...DIRECTORIES.scanSync({ cwd, onlyFiles: false })];
  return [
    ...Arr.map([...FILES.scanSync({ cwd })], relative),
    ...Arr.flatMap(directories, (name) => {
      const path = relative(name);
      return name === "node_modules" || SKIP.has(path) ? [] : filesBelow(path);
    }),
  ];
};

const files = filesBelow("");

const readAll = (paths: ReadonlyArray<string>) =>
  FileSystem.FileSystem.use((fs) =>
    Effect.forEach(
      paths,
      (file) => Effect.map(fs.readFileString(`${ROOT}/${file}`), (text) => [file, text] as const),
      { concurrency: 16 },
    ),
  );

function resolve(from: string, link: string) {
  const parts = Str.split(`${Arr.join(Str.split(from, "/").slice(0, -1), "/")}/${link}`, "/");
  const out: Array<string> = [];
  for (const part of parts) {
    if (part === "." || part === "") {
      continue;
    }
    if (part === ".." && out.length > 0 && out.at(-1) !== "..") {
      out.pop();
    } else {
      out.push(part);
    }
  }
  return Arr.join(out, "/");
}

function slugs(markdown: string) {
  const found = new Set<string>();
  for (const [, heading] of pipe(markdown, Str.matchAll(/^#+ (.+)$/gm))) {
    found.add(
      pipe(
        Str.trim(
          pipe(
            Str.toLowerCase(heading!),
            Str.replaceAll(/`|\*|\[|\]|\(.*?\)/g, ""),
            Str.replaceAll(/[^a-z0-9 -]/g, ""),
          ),
        ),
        Str.replaceAll(" ", "-"),
      ),
    );
  }
  return found;
}

test("every link between the repository's documents resolves, anchors included", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pages = yield* readAll(Arr.filter(files, Str.endsWith(".md")));
      const headings = new Map(Arr.map(pages, ([file, text]) => [file, slugs(text)] as const));
      expect(headings.has("AGENTS.md")).toBe(true);

      const broken: Array<string> = [];
      for (const [file, text] of pages) {
        for (const [, link] of pipe(text, Str.matchAll(/\]\(([^)\s]+)\)/g))) {
          if (pipe(link!, Str.startsWith("http")) || pipe(link!, Str.startsWith("mailto:"))) {
            continue;
          }
          const [path, anchor] = Str.split(link!, "#");
          const target = path === "" ? file : resolve(file, path);
          if (!pipe(target, Str.endsWith(".md"))) {
            if (!(yield* fs.exists(`${ROOT}/${target}`))) {
              broken.push(`${file} -> ${link} (no such file)`);
            }
            continue;
          }
          const anchors = headings.get(target);
          if (anchors === undefined) {
            broken.push(`${file} -> ${link} (no such file)`);
            continue;
          }
          if (anchor !== undefined && !anchors.has(anchor)) {
            broken.push(`${file} -> ${link} (no such heading)`);
          }
        }
      }
      expect(broken).toEqual([]);
    }),
  ));

test("every plain-text ADR reference names an ADR that exists", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const adrs = yield* fs.readDirectory(`${ROOT}/docs/adr`);
      const numbers = new Set(Arr.map(adrs, (name) => /^(\d{4})-/.exec(name)?.[1]));
      const drafts = new Set(Arr.map(adrs, (name) => /^draft-([a-z0-9-]+)\.md$/.exec(name)?.[1]));
      const rootDocs = new Bun.Glob("*.md");
      const sources = new Bun.Glob(
        "{docs,src,workflows,test,desktop}/**/*.{md,ts,tsx,vue,toml,json}",
      );
      const checked = Arr.filter(files, (file) => rootDocs.match(file) || sources.match(file));
      expect(checked).toContain("src/engine.ts");

      const dangling: Array<string> = [];
      for (const [file, text] of yield* readAll(checked)) {
        for (const [mention, number, slug] of pipe(
          text,
          Str.matchAll(/ADR-(?:(\d[\w-]*)|draft-([\w-]+))/g),
        )) {
          const exists = number !== undefined ? numbers.has(number) : drafts.has(slug);
          if (!exists) {
            dangling.push(`${file}: ${mention}`);
          }
        }
      }
      expect(dangling).toEqual([]);
    }),
  ));
