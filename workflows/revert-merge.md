Collie is reverting {{mr}} ({{sha}}) on the branch cut from {{branch}}.

Project root: {{cwd}}
This run's id: {{run.id}}

A note you hand on — to a later step, another agent or a human — goes in
`{{run.dir}}/handoffs/`, never `/tmp`: the Run's record lists it, and it is kept as long
as the Run is.

## revert

The revert of {{mr}} ({{sha}}) stopped on conflicts in: {{files}}.

Finish that revert: resolve those files so the revert is complete, `git add` them and
`git commit --no-edit`. Never rebase, reset or abort it, and never push: Collie runs the
Checks on your commit and pushes the revert branch only once they pass.

Then write your Output: a `summary` of how you resolved each conflicted file.
