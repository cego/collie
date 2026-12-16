import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import {
  afterMergeIn,
  checksIn,
  criteriaIn,
  domainIn,
  isSingleRepo,
  orderedTickets,
  parseDomain,
  planReposOf,
  readPlanRepos,
} from "../src/plan";
import { runEffect } from "./support/effect";

function ticket(file: string, opts: { repo?: string; blockedBy?: string } = {}) {
  const repo = opts.repo === undefined ? "" : `**Repo:** ${opts.repo}\n\n`;
  return {
    file,
    text: `# ${file}\n\n**What to build:** something.\n\n**Blocked by:** ${
      opts.blockedBy ?? "None (can start immediately)"
    }\n\n${repo}**Status:** ready-for-agent\n`,
  };
}

test("a plan whose tickets all say `.`, or say nothing, is single-repo", () => {
  for (const tickets of [
    [ticket("01-a", { repo: "." }), ticket("02-b", { repo: "." })],
    [ticket("01-a"), ticket("02-b")],
  ]) {
    const plan = readPlanRepos(tickets, new Set());
    expect(plan.refusal).toBeNull();
    expect(plan.repos).toEqual([{ path: ".", tickets: ["01-a", "02-b"] }]);
    expect(plan.waves).toEqual([["."]]);
  }
});

test("tickets group by the repository they name, in the order they first appear", () => {
  const plan = readPlanRepos(
    [
      ticket("01-api", { repo: "cego/api" }),
      ticket("02-web", { repo: "cego/web", blockedBy: "01" }),
      ticket("03-api", { repo: "cego/api" }),
    ],
    new Set(["cego/api", "cego/web"]),
  );

  expect(plan.refusal).toBeNull();
  expect(plan.repos).toEqual([
    { path: "cego/api", tickets: ["01-api", "03-api"] },
    { path: "cego/web", tickets: ["02-web"] },
  ]);
});

test("a wave is every repository whose tickets are blocked by no other repository's", () => {
  const plan = readPlanRepos(
    [
      ticket("01-api", { repo: "cego/api" }),
      ticket("02-client", { repo: "cego/client", blockedBy: "01" }),
      ticket("03-web", { repo: "cego/web", blockedBy: "02" }),
      ticket("04-docs", { repo: "cego/docs" }),
    ],
    new Set(["cego/api", "cego/client", "cego/web", "cego/docs"]),
  );

  expect(plan.refusal).toBeNull();
  expect(plan.waves).toEqual([["cego/api", "cego/docs"], ["cego/client"], ["cego/web"]]);
});

test("repositories that block each other are refused, naming the cycle and its tickets", () => {
  const plan = readPlanRepos(
    [
      ticket("01-api", { repo: "cego/api" }),
      ticket("02-web", { repo: "cego/web", blockedBy: "01" }),
      ticket("03-api", { repo: "cego/api", blockedBy: "02" }),
    ],
    new Set(["cego/api", "cego/web"]),
  );

  expect(plan.refusal?.kind).toBe("cycle");
  expect(plan.refusal?.message).toContain("cego/api");
  expect(plan.refusal?.message).toContain("cego/web");
  expect(plan.refusal?.message).toContain("03-api");
  expect(plan.waves).toEqual([]);
});

test("the cycle refusal names the repositories on the cycle and no others", () => {
  const plan = readPlanRepos(
    [
      ticket("01-api", { repo: "cego/api" }),
      ticket("02-web", { repo: "cego/web", blockedBy: "01" }),
      ticket("03-api", { repo: "cego/api", blockedBy: "02" }),
      ticket("04-docs", { repo: "cego/docs", blockedBy: "01" }),
    ],
    new Set(["cego/api", "cego/web", "cego/docs"]),
  );

  expect(plan.refusal?.kind).toBe("cycle");
  expect(plan.refusal?.message).toContain("cego/api");
  expect(plan.refusal?.message).toContain("cego/web");
  expect(plan.refusal?.message).not.toContain("cego/docs");
});

test("a ticket with no Repo: line where others have one is refused, naming it", () => {
  const plan = readPlanRepos(
    [ticket("01-api", { repo: "cego/api" }), ticket("02-web")],
    new Set(["cego/api"]),
  );

  expect(plan.refusal?.kind).toBe("missing-repo");
  expect(plan.refusal?.message).toContain("02-web");
});

test("a repository with no checkout under the root is refused, naming the path", () => {
  const plan = readPlanRepos(
    [ticket("01-api", { repo: "cego/api" }), ticket("02-web", { repo: "cego/web" })],
    new Set(["cego/api"]),
  );

  expect(plan.refusal?.kind).toBe("missing-checkout");
  expect(plan.refusal?.message).toContain("cego/web");
  expect(plan.refusal?.message).not.toContain("cego/api");
});

test("two spellings of one repository are one repository", () => {
  const plan = readPlanRepos(
    [
      ticket("01-api", { repo: "cego/api" }),
      ticket("02-api", { repo: "cego/api/" }),
      ticket("03-api", { repo: "./cego/api" }),
      ticket("04-web", { repo: "cego/web", blockedBy: "01" }),
    ],
    new Set(["cego/api", "cego/web"]),
  );

  expect(plan.refusal).toBeNull();
  expect(plan.repos).toEqual([
    { path: "cego/api", tickets: ["01-api", "02-api", "03-api"] },
    { path: "cego/web", tickets: ["04-web"] },
  ]);
  expect(plan.waves).toEqual([["cego/api"], ["cego/web"]]);
});

test("an unpadded blocker still names the ticket it obviously means", () => {
  const plan = readPlanRepos(
    [
      ticket("01-api", { repo: "cego/api" }),
      ticket("02-web", { repo: "cego/web", blockedBy: "1" }),
    ],
    new Set(["cego/api", "cego/web"]),
  );

  expect(plan.refusal).toBeNull();
  expect(plan.waves).toEqual([["cego/api"], ["cego/web"]]);
});

test("only a word that is nothing but a number is a ticket number", () => {
  // WARNING: the number 2 in a plan means 02-web.md; dropping that edge would start both repositories in one wave.
  const plan = readPlanRepos(
    [
      ticket("01-contract", { repo: "cego/api" }),
      ticket("02-client", { repo: "cego/client", blockedBy: "01" }),
      ticket("03-web", { repo: "cego/web", blockedBy: "01, before the v2 rollout" }),
    ],
    new Set(["cego/api", "cego/client", "cego/web"]),
  );

  expect(plan.refusal).toBeNull();
  expect(plan.waves).toEqual([["cego/api"], ["cego/client", "cego/web"]]);
});

test('a line that names a ticket and then says "none" still names that ticket', () => {
  const plan = readPlanRepos(
    [
      ticket("01-api", { repo: "cego/api" }),
      ticket("02-web", { repo: "cego/web", blockedBy: "01 (none of the others block it)" }),
    ],
    new Set(["cego/api", "cego/web"]),
  );

  expect(plan.refusal).toBeNull();
  expect(plan.waves).toEqual([["cego/api"], ["cego/web"]]);
});

test("a blocker that names no ticket of this plan is refused, not dropped", () => {
  for (const blockedBy of ["the API contract", "07"]) {
    const plan = readPlanRepos(
      [ticket("01-api", { repo: "cego/api" }), ticket("02-web", { repo: "cego/web", blockedBy })],
      new Set(["cego/api", "cego/web"]),
    );

    expect([blockedBy, plan.refusal?.kind]).toEqual([blockedBy, "unknown-blocker"]);
    expect(plan.refusal?.message).toContain("02-web");
  }

  const annotated = readPlanRepos(
    [
      ticket("01-api", { repo: "cego/api" }),
      ticket("02-web", { repo: "cego/web", blockedBy: "01 (the API contract)" }),
    ],
    new Set(["cego/api", "cego/web"]),
  );
  expect(annotated.refusal).toBeNull();
  expect(annotated.waves).toEqual([["cego/api"], ["cego/web"]]);
});

test("two tickets numbered the same are refused, naming both", () => {
  // WARNING: two tickets wearing one number cannot say which an edge points at, so a duplicate is refused.
  const plan = readPlanRepos(
    [
      ticket("01-api", { repo: "cego/api" }),
      ticket("01-web", { repo: "cego/web" }),
      ticket("02-web", { repo: "cego/web", blockedBy: "01" }),
    ],
    new Set(["cego/api", "cego/web"]),
  );

  expect(plan.refusal?.kind).toBe("duplicate-ticket");
  expect(plan.refusal?.message).toContain("01-api");
  expect(plan.refusal?.message).toContain("01-web");
  expect(plan.waves).toEqual([]);
});

test("a repository that is not under the plan's root is refused, naming the ticket", () => {
  for (const outside of ["../other-project", "/srv/other", "cego/../../other", "~/other"]) {
    const plan = readPlanRepos(
      [ticket("01-api", { repo: "cego/api" }), ticket("02-out", { repo: outside })],
      new Set(["cego/api", outside]),
    );

    expect([outside, plan.refusal?.kind]).toEqual([outside, "outside-root"]);
    expect(plan.refusal?.message).toContain("02-out");
    expect(plan.refusal?.message).toContain(outside);
  }
});

test("only the run's own root is a single-repo plan", () => {
  expect(isSingleRepo(readPlanRepos([ticket("01-a", { repo: "." })], new Set()))).toBe(true);
  expect(isSingleRepo(readPlanRepos([ticket("01-a")], new Set()))).toBe(true);
  const named = readPlanRepos([ticket("01-api", { repo: "cego/api" })], new Set(["cego/api"]));
  expect(named.repos).toEqual([{ path: "cego/api", tickets: ["01-api"] }]);
  expect(isSingleRepo(named)).toBe(false);
  expect(isSingleRepo(readPlanRepos([ticket("01-api", { repo: "cego/api" })], new Set()))).toBe(
    false,
  );
});

test("a number claimed twice is refused however many repositories the plan names", () => {
  const plan = readPlanRepos(
    [
      { file: "01-api.md", text: "**Blocked by:** None\n" },
      { file: "01-web.md", text: "**Blocked by:** None\n" },
    ],
    new Set(["."]),
  );
  expect(plan.refusal?.kind).toBe("duplicate-ticket");
  expect(plan.refusal?.message).toContain("01-api.md and 01-web.md");
});

test("a blocker naming nothing in the plan is refused in a single-repository plan too", () => {
  const dangling = readPlanRepos(
    [
      { file: "01-api.md", text: "**Blocked by:** None\n" },
      { file: "02-web.md", text: "**Blocked by:** 07\n" },
    ],
    new Set(["."]),
  );
  expect(dangling.refusal?.kind).toBe("unknown-blocker");
  expect(dangling.refusal?.message).toContain("02-web.md (blocked by 7)");

  const prose = readPlanRepos(
    [{ file: "01-api.md", text: "**Blocked by:** after the migration\n" }],
    new Set(["."]),
  );
  expect(prose.refusal?.kind).toBe("unknown-blocker");
});

test("an ordinary single-repository plan still needs nothing said about repositories", () => {
  const plan = readPlanRepos(
    [
      { file: "01-api.md", text: "**Blocked by:** None\n" },
      { file: "02-web.md", text: "**Blocked by:** 01\n" },
    ],
    new Set(["."]),
  );
  expect(plan.refusal).toBeNull();
  expect(plan.repos).toEqual([{ path: ".", tickets: ["01-api.md", "02-web.md"] }]);
});

test("tickets build in an order that respects Blocked by, and plan order otherwise", () => {
  const ticket = (file: string, blocked: string, title = "a thing") => ({
    file,
    text: `# ${title}\n\n**Blocked by:** ${blocked}\n**Repo:** .\n`,
  });

  const order = orderedTickets([
    ticket("01-api.md", "None", "the API"),
    ticket("02-web.md", "03", "the web client"),
    ticket("03-schema.md", "01", "the schema"),
    ticket("04-docs.md", "None", "the docs"),
  ]);

  expect(Arr.map(order, (s) => s.file)).toEqual([
    "01-api.md",
    "04-docs.md",
    "03-schema.md",
    "02-web.md",
  ]);
  expect(Arr.map(order, (s) => s.title)).toEqual([
    "the API",
    "the docs",
    "the schema",
    "the web client",
  ]);
  expect(Arr.map(order, (s) => s.number)).toEqual(["1", "4", "3", "2"]);
  expect(order[2]!.blockedBy).toEqual(["1"]);
});

test("only this repository's tickets are sliced, and every ticket is returned exactly once", () => {
  const tickets = [
    { file: "01-api.md", text: "# API\n\n**Blocked by:** None\n**Repo:** cego/api\n" },
    { file: "02-web.md", text: "# Web\n\n**Blocked by:** 01\n**Repo:** cego/web\n" },
    { file: "03-more.md", text: "# More\n\n**Blocked by:** None\n**Repo:** cego/api\n" },
  ];
  expect(Arr.map(orderedTickets(tickets, "cego/api"), (s) => s.file)).toEqual([
    "01-api.md",
    "03-more.md",
  ]);
  // WARNING: an edge onto a ticket outside this slice's repo does not hold it back; that ordering is the fan-out's.
  expect(Arr.map(orderedTickets(tickets, "cego/web"), (s) => s.file)).toEqual(["02-web.md"]);
  expect(Arr.map(orderedTickets(tickets), (s) => s.file)).toHaveLength(3);
});

test("a cycle nothing refused still yields every ticket rather than losing one", () => {
  const order = orderedTickets([
    { file: "01-a.md", text: "# A\n\n**Blocked by:** 02\n" },
    { file: "02-b.md", text: "# B\n\n**Blocked by:** 01\n" },
  ]);
  expect(Arr.map(order, (s) => s.file)).toEqual(["01-a.md", "02-b.md"]);
});

test("tickets of one Change that block each other are refused, naming only them", () => {
  const one = readPlanRepos(
    [
      ticket("01-a", { blockedBy: "02" }),
      ticket("02-b", { blockedBy: "01" }),
      ticket("03-c", { blockedBy: "01" }),
    ],
    new Set(),
  );
  expect(one.refusal?.kind).toBe("cycle");
  expect(one.refusal?.message).toContain(": 01-a, 02-b.");
  const repos = readPlanRepos(
    [
      ticket("01-api", { repo: "api", blockedBy: "02" }),
      ticket("02-api", { repo: "api", blockedBy: "01" }),
      ticket("03-web", { repo: "web", blockedBy: "03" }),
    ],
    new Set(["api", "web"]),
  );
  expect(repos.refusal?.kind).toBe("cycle");
  expect(repos.refusal?.message).toContain(": 01-api, 02-api, 03-web.");
});

test("a ticket with no heading is still called something a hand-off can print", () => {
  const order = orderedTickets([{ file: "07-fix-the-picker.md", text: "**Blocked by:** None\n" }]);
  expect(order[0]!.title).toBe("fix the picker");
});

test("a ticket's Checks line names the verifications that will prove it", () => {
  expect(checksIn("# 01\n\n**Checks:** tests, typecheck\n")).toEqual(["tests", "typecheck"]);
  expect(checksIn("**Checks:** `tests`, `docs-install`")).toEqual(["tests", "docs-install"]);
  expect(checksIn("**Checks:** None\n")).toEqual([]);
  expect(checksIn("# 01\n\nno such line\n")).toEqual([]);
  const [slice] = orderedTickets([
    { file: "01-a.md", text: "# 01: a\n\n**Blocked by:** None\n\n**Checks:** tests\n" },
  ]);
  expect(slice!.checks).toEqual(["tests"]);
});

test("under a Projects root that is no repository, a checkout five levels down is a Repo: of its own", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-plan-root-" });
      for (const checkout of ["api", "team/platform/services/billing/ledger"]) {
        yield* fs.makeDirectory(`${root}/${checkout}/.git`, { recursive: true });
      }
      const plan = `${root}/.plan`;
      yield* fs.makeDirectory(`${plan}/issues`, { recursive: true });
      for (const one of [
        ticket("01-api", { repo: "api" }),
        ticket("02-ledger", { repo: "team/platform/services/billing/ledger", blockedBy: "01" }),
      ]) {
        yield* fs.writeFileString(`${plan}/issues/${one.file}.md`, one.text);
      }

      const read = yield* planReposOf(plan, root);
      expect(read.refusal).toBeNull();
      expect(read.waves).toEqual([["api"], ["team/platform/services/billing/ledger"]]);

      yield* fs.writeFileString(
        `${plan}/issues/03-billing.md`,
        ticket("03-billing", { repo: "team/platform/services/billing" }).text,
      );
      const refused = yield* planReposOf(plan, root);
      expect(refused.refusal?.kind).toBe("missing-checkout");
      expect(refused.refusal?.message).toContain("team/platform/services/billing");
    }).pipe(Effect.scoped),
  ));

test("a ticket's acceptance criteria are its checkboxes, each one whole", () => {
  const text = Arr.join(
    [
      "# 05: a",
      "",
      "## Acceptance criteria",
      "",
      "- [ ] **The field.** The Output gains `criteria`, with one",
      "  entry per criterion.",
      "- [x] **Before round one.** Blocking.",
      "  - A nested note, not part of what is copied.",
      "* [ ] Starred.",
      "",
      "- a plain bullet is not a criterion",
      "",
      "## Not in this ticket",
      "",
      "- [ ] Outside its section, a checkbox is not this ticket's.",
    ],
    "\n",
  );
  expect(criteriaIn(text)).toEqual([
    "**The field.** The Output gains `criteria`, with one entry per criterion.",
    "**Before round one.** Blocking.",
    "Starred.",
  ]);
  expect(criteriaIn("- [ ] One.\n\n```\n- [ ] Code.\n```\n")).toEqual(["One."]);
  expect(criteriaIn("# 01\n\nNo boxes here.\n")).toEqual([]);
  const [slice] = orderedTickets([{ file: "01-a.md", text }]);
  expect(slice!.criteria).toHaveLength(3);
});

test("what only a merge can show is not a criterion, and is read as the ticket's after-merge list", () => {
  const afterMerge = Arr.join(
    [
      "## After merge",
      "",
      "- [ ] The nightly deploy counts each registry once.",
      "- The dashboard shows it,",
      "  a day later.",
    ],
    "\n",
  );
  const unheaded = ["# 01: a", "", "- [ ] One.", "", afterMerge, "", "## Notes", "", "- [ ] Two."];
  expect(criteriaIn(Arr.join(unheaded, "\n"))).toEqual(["One.", "Two."]);
  expect(afterMergeIn(Arr.join(unheaded, "\n"))).toEqual([
    "The nightly deploy counts each registry once.",
    "The dashboard shows it, a day later.",
  ]);

  const headed = ["# 01: a", "", "## Acceptance criteria", "", "- [ ] One.", "", afterMerge];
  expect(criteriaIn(Arr.join(headed, "\n"))).toEqual(["One."]);
  expect(afterMergeIn("# 01: a\n\n- [ ] One.\n")).toEqual([]);
});

function inChange(file: string, change: string, opts: { repo?: string; blockedBy?: string } = {}) {
  const plain = ticket(file, opts);
  return { file, text: `${plain.text}**Change:** ${change}\n` };
}

test("one repository's tickets in two Changes are two Changes in two waves, and not single", () => {
  const plan = readPlanRepos(
    [
      ticket("01-api", { repo: "." }),
      ticket("02-web", { repo: ".", blockedBy: "01" }),
      inChange("03-table", "schema", { repo: ".", blockedBy: "01" }),
      inChange("04-index", "schema", { repo: ".", blockedBy: "02, 03" }),
    ],
    new Set(["."]),
  );

  expect(plan.refusal).toBeNull();
  expect(plan.repos).toEqual([
    { path: ".", tickets: ["01-api", "02-web"] },
    { path: ".", change: "schema", stacked: ".", tickets: ["03-table", "04-index"] },
  ]);
  expect(plan.waves).toEqual([["."], [".--schema"]]);
  expect(isSingleRepo(plan)).toBe(false);
});

test("a plan of one Change is single, even when that Change is named", () => {
  const plan = readPlanRepos(
    [inChange("01-a", "schema", { repo: "." }), inChange("02-b", "schema", { blockedBy: "01" })],
    new Set(["."]),
  );
  expect(plan.refusal).toBeNull();
  expect(isSingleRepo(plan)).toBe(true);
  expect(plan.repos).toEqual([{ path: ".", tickets: ["01-a", "02-b"] }]);
});

test("a Change is its repository and its name, so one name in two repositories is two Changes", () => {
  const plan = readPlanRepos(
    [inChange("01-api", "auth", { repo: "api" }), inChange("02-web", "auth", { repo: "web" })],
    new Set(["api", "web"]),
  );
  expect(plan.refusal).toBeNull();
  expect(plan.repos).toEqual([
    { path: "api", change: "auth", tickets: ["01-api"] },
    { path: "web", change: "auth", tickets: ["02-web"] },
  ]);
  expect(plan.waves).toEqual([["api--auth", "web--auth"]]);
});

test("two Changes of one repository that block each other are refused, naming both", () => {
  const plan = readPlanRepos(
    [
      ticket("01-api", { repo: "api" }),
      inChange("02-schema", "schema", { repo: "api", blockedBy: "01" }),
      ticket("03-api", { repo: "api", blockedBy: "02" }),
    ],
    new Set(["api"]),
  );
  expect(plan.refusal?.kind).toBe("cycle");
  expect(plan.refusal?.message).toContain("api, api--schema");
  expect(plan.refusal?.message).toContain("03-api (blocked by api--schema)");
  expect(plan.waves).toEqual([]);
});

test("a repository's Change named as another repository is refused, naming both, rather than run together", () => {
  const plan = readPlanRepos(
    [
      inChange("01-api", "schema", { repo: "api" }),
      ticket("02-api-schema", { repo: "api--schema" }),
    ],
    new Set(["api", "api--schema"]),
  );
  expect(plan.refusal?.kind).toBe("bad-change");
  expect(plan.refusal?.message).toContain("01-api (api, Change: schema)");
  expect(plan.refusal?.message).toContain("02-api-schema (api--schema)");
});

test("a Change name git will not take in a branch name is refused, quoting the ticket", () => {
  for (const name of ["two words", "a..b", "x~1", "trail.lock", "", "-ok/../no"]) {
    const plan = readPlanRepos(
      [ticket("01-api", { repo: "api" }), inChange("02-api", name, { repo: "api" })],
      new Set(["api"]),
    );
    expect([name, plan.refusal?.kind]).toEqual([name, "bad-change"]);
    expect(plan.refusal?.message).toContain(`02-api (Change: "${name}")`);
  }
  expect(
    readPlanRepos([inChange("01-api", "fix/a-b_c.2", { repo: "api" })], new Set(["api"])).refusal,
  ).toBeNull();
});

test("a Change blocked by one of its own repository's is stacked on it; one blocked across repositories is not", () => {
  const plan = readPlanRepos(
    [
      ticket("01-api", { repo: "api" }),
      inChange("02-schema", "schema", { repo: "api", blockedBy: "01" }),
      ticket("03-web", { repo: "web", blockedBy: "01" }),
      inChange("04-cli", "cli", { repo: "web", blockedBy: "02" }),
    ],
    new Set(["api", "web"]),
  );
  expect(plan.refusal).toBeNull();
  expect(plan.waves).toEqual([["api"], ["api--schema", "web"], ["web--cli"]]);
  expect(plan.repos).toEqual([
    { path: "api", tickets: ["01-api"] },
    { path: "api", change: "schema", stacked: "api", tickets: ["02-schema"] },
    { path: "web", tickets: ["03-web"] },
    { path: "web", change: "cli", tickets: ["04-cli"] },
  ]);
});

test("only this Change's tickets are sliced for a Change run", () => {
  const tickets = [
    ticket("01-api", { repo: "api" }),
    inChange("02-schema", "schema", { repo: "api", blockedBy: "01" }),
    ticket("03-more", { repo: "api" }),
  ];
  expect(Arr.map(orderedTickets(tickets, "api"), (s) => s.file)).toEqual(["01-api", "03-more"]);
  expect(Arr.map(orderedTickets(tickets, "api", "schema"), (s) => s.file)).toEqual(["02-schema"]);
});

function needing(file: string, line: string, opts: { repo?: string } = {}) {
  const plain = ticket(file, opts);
  return { file, text: `${plain.text}**Needs merged:** ${line}\n` };
}

test("a ticket's Needs merged line is its Prerequisites; None, or no line, is none", () => {
  const order = orderedTickets([
    needing("01-a.md", "run-ac644eef card, run-e15f4a62"),
    ticket("02-b.md"),
    needing("03-c.md", "None"),
  ]);
  expect(Arr.map(order, (slice) => [slice.file, slice.prerequisites])).toEqual([
    [
      "01-a.md",
      [
        { run: "run-ac644eef", change: "card" },
        { run: "run-e15f4a62", change: null },
      ],
    ],
    ["02-b.md", []],
    ["03-c.md", []],
  ]);
});

test("a Needs merged line Collie cannot read is refused, naming the ticket", () => {
  for (const line of [
    "run-ac644eef card extra",
    "run-ac644eef card, , run-e15f4a62",
    "run-ac644eef a..b",
    "None, run-ac644eef card extra",
  ]) {
    const plan = readPlanRepos([ticket("01-a"), needing("02-b", line)], new Set());
    expect([line, plan.refusal?.kind]).toEqual([line, "bad-prerequisite"]);
    expect(plan.refusal?.message).toContain(`02-b (Needs merged: "${line}")`);
  }
  expect(
    readPlanRepos([needing("01-a", "run-ac644eef.implement card, run-e15f4a62")], new Set())
      .refusal,
  ).toBeNull();
});

function withDomain(
  file: string,
  domain: string,
  opts: { repo?: string; blockedBy?: string } = {},
) {
  const plain = ticket(file, opts);
  return { file, text: `${plain.text}**Domain:** ${domain}\n` };
}

test("a ticket's optional Domain line is parsed case-insensitively and defaults to null when omitted", () => {
  expect(domainIn("# 01\n\n**Blocked by:** None\n")).toBeNull();
  expect(parseDomain("# 01\n\n**Blocked by:** None\n")).toEqual({ ok: true, domain: null });

  for (const [raw, expected] of [
    ["frontend", "frontend"],
    ["  FRONTEND  ", "frontend"],
    ["Design", "design"],
    ["backend", "backend"],
    ["DevOps", "devops"],
    ["PERFORMANCE", "performance"],
    ["general", "general"],
  ] as const) {
    expect(domainIn(`# 01\n\n**Domain:** ${raw}\n`)).toBe(expected);
  }

  const order = orderedTickets([
    withDomain("01-api.md", "  Backend "),
    withDomain("02-ui.md", "FRONTEND", { blockedBy: "01" }),
    ticket("03-plain.md", { blockedBy: "02" }),
  ]);
  expect(Arr.map(order, (slice) => [slice.file, slice.domain])).toEqual([
    ["01-api.md", "backend"],
    ["02-ui.md", "frontend"],
    ["03-plain.md", null],
  ]);

  const plan = readPlanRepos(
    [
      withDomain("01-api.md", "backend", { repo: "." }),
      withDomain("02-ui.md", "frontend", { repo: ".", blockedBy: "01" }),
      ticket("03-plain.md", { repo: ".", blockedBy: "02" }),
    ],
    new Set(["."]),
  );
  expect(plan.refusal).toBeNull();
});

test("an invalid Domain line produces a clear validation error rather than falling back", () => {
  for (const bad of ["", "mobile", "frontend, backend", "fullstack"]) {
    const parsed = parseDomain(`# 01\n\n**Domain:** ${bad}\n`);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.message).toContain(`"${bad}"`);
      expect(parsed.message).toContain("frontend");
    }

    expect(() => domainIn(`# 01\n\n**Domain:** ${bad}\n`)).toThrow(`invalid **Domain:** "${bad}"`);

    expect(() => orderedTickets([withDomain("02-bad.md", bad)])).toThrow("02-bad.md");

    const single = readPlanRepos([ticket("01-a.md"), withDomain("02-bad.md", bad)], new Set(["."]));
    expect([bad, single.refusal?.kind]).toEqual([bad, "bad-domain"]);
    expect(single.refusal?.message).toContain(`02-bad.md (Domain: "${bad}")`);
    expect(single.refusal?.message).toContain(
      "frontend, design, backend, devops, performance, general",
    );

    const multi = readPlanRepos(
      [
        ticket("01-api.md", { repo: "api" }),
        withDomain("02-web.md", bad, { repo: "web", blockedBy: "01" }),
      ],
      new Set(["api", "web"]),
    );
    expect([bad, multi.refusal?.kind]).toEqual([bad, "bad-domain"]);
    expect(multi.refusal?.message).toContain(`02-web.md (Domain: "${bad}")`);
  }
});

test("readPlanRepos refuses tickets without a Domain line when requireDomain is enabled", () => {
  const tickets = [
    withDomain("01-api.md", "backend", { repo: "." }),
    ticket("02-missing.md", { repo: ".", blockedBy: "01" }),
  ];
  expect(readPlanRepos(tickets, new Set(["."])).refusal).toBeNull();

  const refused = readPlanRepos(tickets, new Set(["."]), { requireDomain: true });
  expect(refused.refusal?.kind).toBe("missing-domain");
  expect(refused.refusal?.message).toContain("02-missing.md");
  expect(refused.refusal?.message).toContain(
    "frontend, design, backend, devops, performance, general",
  );

  const valid = readPlanRepos(
    [
      withDomain("01-api.md", "backend", { repo: "." }),
      withDomain("02-ui.md", "frontend", { repo: ".", blockedBy: "01" }),
    ],
    new Set(["."]),
    { requireDomain: true },
  );
  expect(valid.refusal).toBeNull();
});
