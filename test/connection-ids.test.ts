import { expect, test } from "bun:test";
import { inputConnectionForges, resolveConnectionIds } from "../src/engine";

test("inputConnectionForges resolves github for multi-PR release/stage sets and roaming repository inputs", () => {
  const multiGithub = inputConnectionForges(
    { mr: "diff-target" },
    { mr: "https://github.com/cego/collie/pull/1 https://github.com/cego/collie/pull/2" },
  );
  expect([...multiGithub]).toEqual(["github"]);
  expect(resolveConnectionIds(["gitlab", "helle"], multiGithub)).toEqual(["github", "helle"]);

  const mixed = inputConnectionForges(
    { mr: "diff-target" },
    { mr: "https://github.com/cego/collie/pull/1 https://gitlab.com/cego/app/-/merge_requests/2" },
  );
  expect(resolveConnectionIds(["gitlab"], mixed)).toEqual(["gitlab", "github"]);

  const roamingGithub = inputConnectionForges(
    { repository: "repository" },
    { repository: "https://github.com/cego/collie.git" },
  );
  expect([...roamingGithub]).toEqual(["github"]);
  expect(resolveConnectionIds(["gitlab"], roamingGithub)).toEqual(["github"]);

  const roamingGitlab = inputConnectionForges(
    { repository: "repository" },
    { repository: "git@gitlab.cego.dk:team/app.git" },
    "gitlab.cego.dk",
  );
  expect([...roamingGitlab]).toEqual(["gitlab"]);
  expect(resolveConnectionIds(["gitlab", "github"], roamingGitlab)).toEqual(["gitlab"]);
});
