The shared branch {{branch}} is this checkout's branch. Collie merged {{target}} into it to
keep it current.

Project root: {{cwd}}
This run's id: {{run.id}}

A note you hand on — to a later step, another agent or a human — goes in
`{{run.dir}}/handoffs/`, never `/tmp`: the Run's record lists it, and it is kept as long
as the Run is.

## merge

Collie merged origin/{{target}} ({{sha}}) into {{branch}}, and the merge stopped on
conflicts in: {{files}}.

Finish that merge: resolve those files so both sides' work is kept, `git add` them and
`git commit --no-edit`. Never rebase, reset or abort it, and never push: Collie runs the
Checks on your commit and pushes {{branch}} only once they pass.

Then write your Output: a `summary` of how you resolved each file.
