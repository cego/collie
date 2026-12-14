The task, in my words:

{{inputs.goal}}

Project root: {{cwd}}
This run's id: {{run.id}}

A note you hand on — to a later step, another agent or a human — goes in
`{{run.dir}}/handoffs/`, never `/tmp`: the Run's record lists it, and it is kept as long
as the Run is.

{{rooting}}

## task

Do the task above, here.

If you changed code in a repository and no checks are named for this run, name the ones
that prove the change: `collie run intent verification {{run.id}} --name <name> -- <command>`,
once per check. Collie runs them when the run ends and shows what they said.

{{measure}}

Then write your Output: a `summary` of what you did or found. Where a decision, approval
or action only a person can give stands between you and finishing, put it in `blocked`,
with the options you see: the Run asks them and can send you back. Where the work went
wrong and no decision would let you finish, put that in `failed`.

## resume

You stopped on this, waiting on a person:

{{blocker}}

They chose to resume. Whatever they told you in this session since you stopped is their
decision: act on it and carry on with the task above, here.

Then write your Output again, as before: a `summary`, `blocked` for a decision, approval or
action only a person can give, or `failed` where the work went wrong.

## projects-root

The project root above is the Projects root, and it is not a repository: find the
repository under it that the task is about, and work there. Where the task is about no
repository, do it from here.
A check you name for that repository takes
`--cwd <its directory, relative to the project root>`, so Collie runs it there.
