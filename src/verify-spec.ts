import * as Str from "effect/String";
import * as Arr from "effect/Array";
import { pipe as pipe_ } from "effect/Function";
import { Data, Effect, FileSystem, Path, Schema, flow, Result } from "effect";
import { CommandLine } from "effect/process";
import { addressOf, RunRecords } from "./run-records";
import { markRefused, VerifySpecSchema } from "./verify-model";
import type { VerifySpec } from "./verify-model";

export { markRefused, VerifySpecSchema };
export type { VerifySpec };

const decodeGiven = Schema.decodeUnknownResult(Schema.fromJsonString(VerifySpecSchema));

const ApprovedJson = Schema.fromJsonString(Schema.Array(VerifySpecSchema));
const decodeApproved = Schema.decodeUnknownEffect(ApprovedJson);
export const encodeApproved = flow(Schema.encodeResult(ApprovedJson), Result.getOrThrow);

const approvedAt = (evidenceDir: string) => {
  const { run, prefix } = addressOf(evidenceDir);
  return { run, name: `${prefix}approved.json` };
};
const decodeOrNone = (raw: string | null) =>
  raw === null
    ? Effect.succeed<ReadonlyArray<VerifySpec>>([])
    : decodeApproved(raw).pipe(Effect.orElseSucceed(() => []));

// WARNING: checks are frozen into the Run's evidence at start; editing the file changes only the next Run.
export const approvedIn = (evidenceDir: string) =>
  RunRecords.use((records) => {
    const at = approvedAt(evidenceDir);
    return records.fact(at.run, at.name);
  }).pipe(Effect.flatMap(decodeOrNone));

export const updateApproved = (
  evidenceDir: string,
  change: (frozen: ReadonlyArray<VerifySpec> | null) => ReadonlyArray<VerifySpec>,
) =>
  RunRecords.use((records) => {
    const at = approvedAt(evidenceDir);
    return records.update(at.run, at.name, (raw) =>
      Effect.map(decodeOrNone(raw), (frozen) =>
        encodeApproved(change(raw === null ? null : frozen)),
      ),
    );
  }).pipe(Effect.flatMap(decodeOrNone));

export function givenVerifications(values: ReadonlyArray<string>) {
  const specs: Array<VerifySpec> = [];
  for (const value of values) {
    const decoded = decodeGiven(value);
    if (decoded._tag === "Failure") {
      const returned:
        | { readonly ok: true; readonly specs: ReadonlyArray<VerifySpec> }
        | { readonly ok: false; readonly error: string } = {
        ok: false,
        error: `--verify ${value} is not a verification: ${String(decoded.failure)}`,
      };
      return returned;
    }
    specs.push(decoded.success);
  }
  const returned:
    | { readonly ok: true; readonly specs: ReadonlyArray<VerifySpec> }
    | { readonly ok: false; readonly error: string } = { ok: true, specs };
  return returned;
}

export class ApprovedUnreadable extends Data.TaggedError("ApprovedUnreadable")<{
  file: string;
  why: string;
}> {
  override get message() {
    return `${this.file} is not a list of verifications: ${this.why}`;
  }
}

export const encodeApprovedFile = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Array(VerifySpecSchema), { space: 2 })),
  Result.getOrThrow,
);

export const PROJECT_FILE = ".collie/verify.json";
export const USER_FILE = "verify.json";
// WARNING: a remote whose path would leave verify/ maps to null.
export const rememberedFile = (userDir: string, project: string) =>
  Arr.some(Str.split(project, "/"), (part) => part === "" || part === "." || part === "..")
    ? null
    : `${userDir}/verify/${project}.json`;

// WARNING: the first layer found wins whole and is never merged; an undecodable file is an error, never an empty set.
export const approvedFrom = Effect.fn("VerifySpec.approvedFrom")(function* (layers: {
  readonly cwd: string;
  readonly userDir: string;
  readonly project?: string | null;
  readonly base?: { readonly ref: string; readonly text: string | null };
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const onDisk = (file: string) => ({
    file,
    text: fs.readFileString(file).pipe(Effect.orElseSucceed(() => null)),
  });
  const remembered = layers.project ? rememberedFile(layers.userDir, layers.project) : null;
  const files = [
    layers.base === undefined
      ? onDisk(path.join(layers.cwd, PROJECT_FILE))
      : {
          file: `${path.join(layers.cwd, PROJECT_FILE)} at ${layers.base.ref}`,
          text: Effect.succeed(layers.base.text),
        },
    ...(remembered === null ? [] : [onDisk(remembered)]),
    onDisk(path.join(layers.userDir, USER_FILE)),
  ];
  const decodeApproved = Schema.decodeEffect(ApprovedJson);
  for (const { file, text: reading } of files) {
    const text = yield* reading;
    if (text === null) {
      continue;
    }
    const decoded = yield* decodeApproved(Str.trim(text)).pipe(Effect.result);
    if (decoded._tag === "Failure") {
      return yield* new ApprovedUnreadable({ file, why: String(decoded.failure) });
    }
    return Arr.map(decoded.success, (spec) => ({ ...spec, argv: [...spec.argv] }));
  }
  const none: Array<VerifySpec> = [];
  return none;
});

// WARNING: an Intent with no verification is a Run with no checks; the seeded copy must not refill it.
export function approvedFor(
  seeded: ReadonlyArray<VerifySpec>,
  intent: { readonly authority: { readonly run_verification: ReadonlyArray<VerifySpec> } } | null,
) {
  return intent === null ? seeded : intent.authority.run_verification;
}

export function renderApproved(approved: ReadonlyArray<VerifySpec>) {
  if (approved.length === 0) {
    return "(no check is named for this Run yet)";
  }
  return Arr.join(
    Arr.map(approved, (spec) =>
      spec.ci === undefined
        ? `- ${spec.name}: ${CommandLine.display([spec.executable, ...spec.argv])} (in ${spec.cwd})`
        : `- ${spec.name}: left to CI (job ${spec.ci}), do not run it`,
    ),
    "\n",
  );
}

const PACKAGE_MANAGERS = new Set(["bun", "npm", "pnpm", "yarn", "deno"]);
const TARGET_TOOLS = new Set(["make", "just"]);

const cleanPath = (word: string) => {
  const trimmed = pipe_(word, Str.startsWith("./")) ? pipe_(word, Str.slice(2)) : word;
  return pipe_(trimmed, Str.startsWith("/"))
    ? (Str.split(trimmed, "/").at(-1) ?? trimmed)
    : trimmed;
};

const EMPTY_FLAGS: ReadonlySet<string> = new Set();
const CARGO_VALUED_FLAGS: ReadonlySet<string> = new Set(["-C", "--config", "--color", "-Z"]);
const PYTEST_VALUED_FLAGS: ReadonlySet<string> = new Set([
  "-k",
  "-m",
  "-c",
  "-o",
  "-p",
  "-W",
  "-n",
  "-r",
  "--rootdir",
  "--confcutdir",
  "--basetemp",
  "--junitxml",
  "--maxfail",
  "--tb",
  "--capture",
  "--log-level",
  "--log-cli-level",
  "--cov",
  "--cov-report",
  "--dist",
  "--durations",
  "--ignore",
  "--deselect",
  "--color",
]);
const MAKE_VALUED_FLAGS: ReadonlySet<string> = new Set([
  "-C",
  "-f",
  "-I",
  "-o",
  "-W",
  "-j",
  "-l",
  "--directory",
  "--file",
  "--makefile",
  "--include-dir",
]);
const JUST_VALUED_FLAGS: ReadonlySet<string> = new Set([
  "-f",
  "-d",
  "-E",
  "--justfile",
  "--working-directory",
  "--dotenv-path",
  "--dotenv-filename",
  "--set",
  "--shell",
  "--color",
]);
const MISE_VALUED_FLAGS: ReadonlySet<string> = new Set([
  "-C",
  "--cd",
  "-E",
  "--env",
  "-j",
  "--jobs",
]);
const COMPOSER_VALUED_FLAGS: ReadonlySet<string> = new Set(["-d", "--working-dir"]);
const PHP_VALUED_FLAGS: ReadonlySet<string> = new Set([
  "-d",
  "-c",
  "-f",
  "-r",
  "-B",
  "-R",
  "-F",
  "-E",
  "-z",
  "-S",
  "-t",
]);
const UV_VALUED_FLAGS: ReadonlySet<string> = new Set([
  "--with",
  "--with-editable",
  "--with-requirements",
  "--python",
  "-p",
  "--directory",
  "--project",
  "--package",
  "--extra",
  "--group",
  "--only-group",
  "--no-group",
  "--env-file",
  "--index",
  "--default-index",
  "--find-links",
  "--config-file",
  "--cache-dir",
  "-C",
  "--color",
  "--script",
  "-m",
  "--module",
]);

const positionalsOf = (args: ReadonlyArray<string>, valuedFlags: ReadonlySet<string>) => {
  const out: Array<string> = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (pipe_(word, Str.startsWith("-"))) {
      if (!pipe_(word, Str.includes("=")) && valuedFlags.has(word)) {
        i += 1;
      }
      continue;
    }
    out.push(word);
  }
  return out;
};

export function checkNameOf(executable: string, argv: ReadonlyArray<string>): string {
  const tool = Str.split(executable, "/").at(-1) ?? executable;
  const passed = argv.indexOf("--");
  const head = passed === -1 ? argv : argv.slice(0, passed);
  const words = positionalsOf(
    head,
    tool === "cargo"
      ? CARGO_VALUED_FLAGS
      : tool === "pytest"
        ? PYTEST_VALUED_FLAGS
        : tool === "make"
          ? MAKE_VALUED_FLAGS
          : tool === "just"
            ? JUST_VALUED_FLAGS
            : tool === "mise"
              ? MISE_VALUED_FLAGS
              : tool === "composer"
                ? COMPOSER_VALUED_FLAGS
                : tool === "php"
                  ? PHP_VALUED_FLAGS
                  : tool === "uv"
                    ? UV_VALUED_FLAGS
                    : EMPTY_FLAGS,
  );
  const [first] = words;
  if (first === undefined) {
    return tool;
  }
  if (PACKAGE_MANAGERS.has(tool)) {
    const script = words.at(-1);
    if (first === "run" && words.length > 1 && script !== undefined) {
      return cleanPath(script);
    }
    return /^[\w:-]+$/.test(first) ? `${tool} ${first}` : `${tool} ${cleanPath(first)}`;
  }
  if (tool === "cargo") {
    const sub = Arr.findFirst(words, (word) => !pipe_(word, Str.startsWith("+")));
    return sub._tag === "Some" ? `${tool} ${sub.value}` : tool;
  }
  if (tool === "go") {
    return `${tool} ${first}`;
  }
  if (tool === "pytest") {
    return `${tool} ${cleanPath(first)}`;
  }
  if (TARGET_TOOLS.has(tool)) {
    const target = Arr.filter(words, (word) => !pipe_(word, Str.includes("="))).at(-1);
    return target === undefined ? tool : `${tool} ${target}`;
  }
  if (tool === "mise") {
    if ((first === "exec" || first === "x") && passed !== -1 && argv.length > passed + 1) {
      return checkNameOf(argv[passed + 1]!, argv.slice(passed + 2));
    }
    const task = first === "run" && words.length > 1 ? words.at(-1) : first;
    return task === undefined ? tool : `${tool} ${task}`;
  }
  if (tool === "composer") {
    const script =
      (first === "run" || first === "run-script") && words.length > 1 ? words.at(-1) : first;
    return script === undefined ? tool : `${tool} ${script}`;
  }
  if (tool === "php") {
    if (first === "artisan" || pipe_(first, Str.endsWith("/artisan"))) {
      return words[1] === undefined ? `${tool} artisan` : `${tool} artisan ${words[1]}`;
    }
    return `${tool} ${cleanPath(first)}`;
  }
  if (tool === "uv") {
    if (first === "run" && words.length > 1) {
      const cmd = cleanPath(words[1]!);
      return words[2] === undefined ? `${tool} ${cmd}` : `${tool} ${cmd} ${cleanPath(words[2])}`;
    }
    return `${tool} ${first}`;
  }
  return tool;
}
