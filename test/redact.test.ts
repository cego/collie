import * as Arr from "effect/Array";
import { flow } from "effect/Function";
import { Result, Schema } from "effect";
import { expect, test } from "bun:test";
import { stringifyJson } from "../src/json";
import { redact, scrub } from "../src/redact";

const decodeJson = flow(
  Schema.decodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);

// WARNING: Joined from parts so repository secret scanners do not mistake synthetic fixtures for live credentials.
const joined = (...parts: ReadonlyArray<string>) => Arr.join(parts, "");

test("scrubs lowercase, mixed-case, and quoted JSON/YAML secret pairs while preserving quotes and delimiters", () => {
  expect(redact("token=mysecretvalue123")).toBe("token=<redacted>");
  expect(redact("password: my-db-pass")).toBe("password: <redacted>");
  expect(redact("secret=topsecret123, ok=true")).toBe("secret=<redacted>, ok=true");
  expect(redact("api_key: key-987654321")).toBe("api_key: <redacted>");
  expect(redact("api-key=key-987654321")).toBe("api-key=<redacted>");
  expect(redact("GITLAB_TOKEN=hunter2hunter2hunter2")).toBe("GITLAB_TOKEN=<redacted>");

  const jsonInput = stringifyJson({
    token: "my-secret-token",
    password: "my-password",
    secret: "my-secret",
    apiKey: "my-api-key",
    max_tokens: 4096,
  });
  const jsonScrubbed = scrub(jsonInput);
  expect(jsonScrubbed.removed).toHaveLength(4);
  expect(decodeJson(jsonScrubbed.text)).toEqual({
    token: "<redacted>",
    password: "<redacted>",
    secret: "<redacted>",
    apiKey: "<redacted>",
    max_tokens: 4096,
  });

  const yamlInput = "password: 'my secret pass'\nsecret: \"another secret\"\nmax_tokens: 4096";
  expect(redact(yamlInput)).toBe(
    "password: '<redacted>'\nsecret: \"<redacted>\"\nmax_tokens: 4096",
  );
});

test("scrubs HTTP Authorization Bearer and Basic headers case-insensitively", () => {
  expect(redact("Authorization: Bearer short-secret")).toBe("Authorization: Bearer <token>");
  expect(redact("authorization: bearer another-secret-value")).toBe(
    "authorization: bearer <token>",
  );
  expect(redact("Authorization: Basic dXNlcjpwYXNz")).toBe("Authorization: Basic <token>");
  expect(redact("authorization: basic YWRtaW46c2VjcmV0")).toBe("authorization: basic <token>");

  const headerJson = '{"Authorization": "Basic dXNlcjpwYXNz"}';
  expect(decodeJson(redact(headerJson))).toEqual({ Authorization: "Basic <token>" });

  const standaloneBearer = joined("bearer ", "eyJhbGciOiJIUzI1NiJ9", "aaaaaaaaaaaaaaaaaaaa");
  expect(redact(`try ${standaloneBearer}`)).toBe("try Bearer <token>");
});

test("scrubs embedded URL credentials while leaving SSH targets and keyless URLs intact", () => {
  expect(redact("clone https://alice:s3cr3t@git.example.com/org/repo.git")).toBe(
    "clone https://<redacted>@git.example.com/org/repo.git",
  );
  expect(redact("db postgres://admin:hunter2@db.internal:5432/collie")).toBe(
    "db postgres://<redacted>@db.internal:5432/collie",
  );
  expect(redact("registry https://:onlypass@registry.example.com/v2/")).toBe(
    "registry https://<redacted>@registry.example.com/v2/",
  );
});

test("scrubs multi-line PEM private key blocks", () => {
  const rsaKey = Arr.join(
    [
      "before",
      joined("-----BEGIN RSA ", "PRIVATE KEY-----"),
      "MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhg",
      "secondlineofbase64payload==",
      joined("-----END RSA ", "PRIVATE KEY-----"),
      "after",
    ],
    "\n",
  );
  const scrubbed = scrub(rsaKey);
  expect(scrubbed.text).toBe("before\n<private key>\nafter");
  expect(scrubbed.removed).toEqual(["<private key>"]);

  const opensshKey = Arr.join(
    [
      joined("-----BEGIN OPENSSH ", "PRIVATE KEY-----"),
      "b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=",
      joined("-----END OPENSSH ", "PRIVATE KEY-----"),
    ],
    "\n",
  );
  expect(redact(opensshKey)).toBe("<private key>");
});

test("scrubs GitLab, Linear, AWS STS, and Google token prefixes", () => {
  const gitlabPrefixes = [
    "glpat-",
    "gloas-",
    "glrt-",
    "glcbt-",
    "gldt-",
    "glimt-",
    "glptt-",
    "glagent-",
  ];
  for (const prefix of gitlabPrefixes) {
    const token = joined(prefix, "synthetic0000000000test");
    const scrubbed = scrub(`using ${token} here`);
    expect(scrubbed.text).toBe("using <gitlab token> here");
    expect(scrubbed.removed).toEqual(["<gitlab token>"]);
  }

  const linear = joined("lin_api_", "synthetic000000000000000000000000");
  expect(scrub(`linear ${linear}`)).toEqual({
    text: "linear <linear token>",
    removed: ["<linear token>"],
  });

  const awsSts = joined("ASIA", "SYNTHETIC0000TST");
  expect(scrub(`aws ${awsSts}`)).toEqual({
    text: "aws <aws key id>",
    removed: ["<aws key id>"],
  });

  const google = joined("AIza", "SySynthetic000000000000000000000000");
  expect(scrub(`google ${google}`)).toEqual({
    text: "google <google api key>",
    removed: ["<google api key>"],
  });
});

test("leaves git SHAs, Run and Task IDs, file paths, SSH targets, and non-secret prose unaltered", () => {
  const safeInputs = [
    "commit db8a6c409f1e2d3c4b5a69788796a5b4c3d2e1f0",
    "run-22e6143c.implement.implement-.--security task-7a26a3b8",
    "/home/mk/.collie/worktrees/collie/src/redact.ts",
    "ssh mk@vm-mk and ssh://mk@vm-mk",
    "git@github.com:cego/collie.git",
    "https://example.com:8080/path/with/user@host",
    "max_tokens: 4096",
    "token_count=12",
    '{"max_tokens": 4096, "prompt_tokens": 120, "token": "", "password": null, "secret": false}',
    "the bearer of the report checked basic usage",
  ];
  for (const input of safeInputs) {
    expect(scrub(input)).toEqual({ text: input, removed: [] });
  }
});
