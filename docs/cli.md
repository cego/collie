# CLI

Every capability Collie exposes on its board is also a command, because its front doors are thin
adapters over the same services ([ADR-0003](adr/0003-collie-is-one-effect-program.md)). This
page is the contract for driving Collie from a script or an agent.

`--json` is the machine-readable surface. Everything else Collie writes — run directory
files included — is internal mechanics that can change without notice; if you need it,
there is a command for it.

For the vocabulary, see [`CONTEXT.md`](../CONTEXT.md). For what each workflow is for, see
[Workflows](workflows.md).

## Publish a Run's merge request

`collie run publish <run> --title "<title>" --file <path> --request-id <request>` asks the
host to check, push, and open the branch's merge request. Use `--onto <branch>` for a
target other than the default branch. The file must be on the Run's Machine.

The host checks the title, file, and full commit messages before pushing. A refusal names
the leaked phrase and its location, including the commit's short SHA. Reword locally and
retry with a new request id. Collie's own repository keeps its internal vocabulary.

When the branch already has an open merge request, the file becomes a note and `--title`
is optional. The host adds a hidden marker and records the returned URL on the Run.
Add `--replace-description` to replace that merge request's whole description with the
file, marker appended, instead of posting a note. The file is checked as the
`description`, and a refusal leaves the forge's description as it was. On a branch with no
open merge request the flag changes nothing: the file opens it as its description.
`--replace-description` is refused with `--push-only`.
Repeating a successful request id returns its result without publishing again.
`--json` returns `mr_url` and `pushed`. Auto-merge must be off before publishing.

Earlier build and fix steps use `collie run publish <run> --push-only --request-id <request>`.
This checks commit messages and pushes without opening a merge request or posting a note.
It needs neither `--title` nor `--file`, and returns `pushed` in JSON.
Add `--skip-ci` to skip GitLab CI for a review push; GitHub ignores this flag.
CI fixes omit `--skip-ci` so their pipeline runs. `--skip-ci` requires `--push-only`.

A rebased branch is published with `--force-with-lease`, with or without `--push-only`.
It covers only a branch a Run of the same Task created on this origin and the forge reports
unprotected; a forge that cannot say counts as protected. The host pushes with a lease at
the newest head a Run of the Task recorded publishing to that branch, not at the checkout's
`origin/<branch>`, which a fetch moves. A push nobody in the Task made, a protected
branch, a branch the Task did not create, or one it never published is refused, and origin
keeps what it had. Without the flag a rebased head is refused as non-fast-forward, and the
reason names `--force-with-lease`.

## Global flags

Put these before the subcommand:

| Flag                      | What it does                                                       |
| ------------------------- | ------------------------------------------------------------------ |
| `--json`                  | Emit one machine-readable envelope instead of text.                |
| `--workspace <directory>` | Root the command at that checkout or directory.                    |
| `--machine <name>`        | Reach that paired Machine, by core's name for it.                  |
| `--log-level <lvl>`       | `all`, `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `none`. |

```sh
collie --json --workspace /src/repo run start plan --input goal="ship it" --input then=
```

`--machine` is for a command that names no Run: `board`, `run start`, `run list`,
`schedule`, `cleanup`, `models`, `routing`, `connections` and `doctor`. A
command that names a Run needs none (see [Another Machine's Runs](#another-machines-runs)).
A start on another Machine opens its own Task there, so `--task` is refused with it, and
the module is the one that Machine has saved.

## Another Machine's Runs

A Run id names one Run, so a command about one goes to the Machine that has it: `run show`,
`run wait`, `run steer`, `run answer`, `run hold`, `run stop`, `run end-agent`, `run resume`, `run action`,
`run follow-up`, the Run's records (`output`, `metrics`, `cards`, `drift`, `disposition`,
`deliveries` and `checks`), Intent edits and `verify` ask this Machine's host first, then each paired Machine, then each
Machine core lists that is not paired yet, pairing it on the way. The envelope is the one
the command gives at home; `run show` adds `machine`, the Machine the Run is on. A Run no
Machine has is `run_not_found`, and its `details` name every Machine asked (`machines`) and
any that did not answer (`away`).

Intent edits, override clearing and remembered checks execute on the owning host, with
the caller recorded. `verify` runs inside its checkout and streams output back.
`run checks --follow` streams that host's live log; paths it returns belong to that Machine.

Add a Machine to core with [`collie machine add`](#collie-machine). The first command that
reaches it opens this computer's SSH connection to it, as
[`collie machine connect`](#collie-machine) does, which asks for that login's approval
once, where the command runs, and pairs the two through it; from then on the Machines talk
over a TLS WebSocket the dialled one listens for on port 47217. A connection already
open, as one Desktop opened, is ridden and nothing is asked. A pairing whose connection has gone before it asks fails with what ssh said; it never logs
in by itself. [`collie machine forget`](#collie-machine) forgets the pairing on both sides. A host's
own jobs never start an SSH login, so a Machine no command has reached yet is
`invalid_state` for them: not paired yet.

A command that reaches a Machine whose link waits on an SSH connection (`waits` in
[`machine list`](#collie-machine)) opens one the same way, then reaches it once more. A
host's own jobs — Schedules, reports, settings and definitions sync — open nothing: theirs
is `machine_unreachable` with `details.waits` `ssh_connection`, naming
`collie machine connect <name>`.

The receiving host records each operation as the front door that asked — `cli`, or
`cli-tty` for a person at a terminal — with `from.machine` naming the Machine it came from
(the installation id and the name it was paired under).

### `collie machine`

```sh
collie machine list
collie machine connect <name> [--target <ssh target>]
collie machine add <name> --target <ssh target>
collie machine forget <name>
collie machine invite --for <installation> --name <name> [--address <host>]
```

The Machines are core's machine list, by core's name for each. `data.backend` is always
`core`; `data.roster` is the list, with each Machine's `label` (its name), `target` (how
SSH reaches it) and `session` (`default`). A list core could not be asked for is `null`
with `rosterFailure` saying why, never an empty one, and then a Machine core may keep is
`added: null`: not known, rather than not there. A read core accepts but does not answer is
given five seconds (`COLLIE_ROSTER_READ_WITHIN`, which has to be a finite positive duration),
then reported the same way.

`list` names each Machine paired with this one, which side dials (`out`: this one dials it;
`in`: it dials this one), and whether it answers now. Its `data.machines` is each one's
`installation`, `name`, `dials`, `url`, `build` (last read, or null), `state` (`live`, `connecting` or `away`), `since`
and `failure`, never the secret. `data.build` is this Machine's build. A listener that could not take its port says why in
`failure`. Each also says which way its link goes, and what each way saw:

- `transport`: `direct` or `ssh` for a live link, else null. The side that is dialled
  says what its dialler declared.
- `direct`: what the direct way saw when it last failed; a live `ssh` link keeps why
  direct failed.
- `ssh`: what the SSH way saw when it was last tried and failed.
- `connection`: for a Machine this one dials, whether this computer holds an SSH
  connection to it; null for one that dials in.
- `waits`: `ssh_connection` while the link is not up because direct failed and no SSH
  connection is open, else null.
- `added`: whether core keeps a Machine this one dials; null for an incoming peer. A
  pairing core does not keep, including one made before the migration,
  is kept, and its human line says `not added to core: collie machine connect <name> adds it`.
  Without `--target`, connect reaches it by its name, as ssh's own configuration resolves it.

Each is null in an older Machine's answer. The human line puts the transport after the
state, as `live	ssh (direct: <why>)` or `live	direct`, and a link not up as
`connecting	direct: <why>; ssh: <what it saw>`.

**Over SSH by itself.** Each connect tries the peer's port first, bounded to five seconds.
Where that fails and this computer holds an SSH connection to the Machine, the link goes
through a tunnel that connection forwards, with the same pinned certificate and secret.
Its channels and dial-backs go the same way while it is up, and its next connect tries
direct again. The host never logs in: with no connection open, the link waits, and
`machine list` says what opens one.

`connect` opens this computer's SSH connection to the Machine by that name, where
none is open: one `ssh` master with `ControlPersist`, under the user's SSH config, whose
login prompt or SSO banner shows on this command's stderr. ssh keeps it open after the
command returns. It is bounded to two minutes, after which it is `machine_unreachable`
naming the Machine and the last thing ssh said. It then wakes this host's link to that
Machine, so the link does not wait out its backoff. It also has
core dial the Machine now (`machine.connect`), which connects at once now that the
connection is open; for a paired Machine core does not keep yet, it adds it as `add` does.
Its `data` is `machine`, `path` (the control path), `opened`, false where a connection was
already open, and `added`. A Machine no list names is reached at `--target`, as onboarding
reaches a VM before it is added; with neither it is `invalid_input`.

`add` opens the SSH connection to `--target` as `connect` does,
then adds the Machine to core under `<name>` (`machine.add`) with a `via` that rides that
connection: `ssh -S <control path> -o ControlMaster=no -o ProxyCommand=false -T <target>`.
That command fails at once where the connection has gone, so core never starts a login
nobody sees: core retries, and connects once a front door opens the connection again. It
never asks core to install `hc`; the release onboarding places carries it. Core refusing,
as `hc_missing` or `already_added`, is `operation_failed` with core's words.

`forget` unpairs the Machine on both sides, ends this computer's SSH connection to it, and
has core forget it (`machine.rm`). Nothing on it is stopped.

**Closing.** Reading core's list forgets no pairing and closes no SSH connection.
Only `forget` does.

`live` means the control link is up. `connecting` names the dialler's last failure while
it retries. `away` says when the listener lost its peer's control link and why. A call
to an away Machine is `machine_unreachable`, with its name and what was seen, within
five seconds. After sleep, the dialling host reconnects without an SSH login.

`invite` is plumbing: it is what pairing runs on the other Machine over SSH, and nobody
types it. It makes this Machine's certificate the first time (with `openssl`, an EC P-256
key, its names and addresses and `--address` on it), mints a secret for the installation
asking, keeps the pairing and starts the listener. Its `data` is this Machine's
`installation`, the `port`, the `certificate` and the `secret`.

## Where a run roots

A run is rooted at the directory Collie is standing in. To run against another repository,
pick one of:

- `cd` into it.
- Set `COLLIE_CWD=<path>` — the working directory for the picker and the agents, and the
  root of a CLI run.
- Pass `--workspace <directory>`, a path or a checkout's name under the Projects root,
  which re-roots the run there.

`collie run list` lists local and live peers' Runs with their `machine`, newest first. Its
JSON includes `machines`, naming any peer that was away. A selected Task narrows local Runs
to that Task; peer Runs stay visible. `--machine` lists only that Machine. See
[Tasks](#tasks).

It answers one bounded page: the 50 newest Runs of Live Tasks, each as a summary. A Task
folded into History is left out unless the listing asks for History. A summary is the
board's facts about the Run: `runId`, `machine`, `workflow`, `task`, `state`, `created`,
`updated` (when its card last changed), `park` (the park cause, or null), `blocker` (the
question it asks, or why it is parked or failed), `agent` (its agent on the board),
`branch`, `head`, and `next` (what it waits for next: an answer, CI, a timer). The flags:

- `--all`: History too. The host reads Runs newest first by when each was admitted, a
  page at a time, so a Run admitted while you page does not move the next page.
- `--status <state>`, repeatable: `live`, `parked`, `needs-you`, `succeeded`, `failed` or
  `stopped`. A finished state (`succeeded`, `failed` or `stopped`) reads History, as
  `--all` does.
- `--limit <n>`: at most this many Runs, from 1 to 500; 50 by default.
- `--fields summary|full`: `full` gives each Run's whole view, as `run show` reads it.
- `--after <next>`: the page after the one that gave `next`, under the same filters. It
  takes no other flag.
- `--since <cursor>`: only the Runs changed after the answer that gave `cursor`.

Every answer carries `complete` (true only when nothing was left out and no Machine was
away), `omitted` (how many matching Runs it left out; a page read from History is not
counted, so there `omitted` is 1 while another page follows), `next` (the token for `--after`, or
null on the last page) and `cursor` (the token for a later `--since`). A `cursor` given to
`--after`, or a `next` given to `--since`, is refused with `invalid_input` naming the right
flag. Each token carries its host's start, so one given before that host started again is
refused with `stale_cursor`: list again from the first page or a fresh `cursor`. The text
output ends with how many were left out and the command that continues.

No call answers every Run at once: `--fields full` is bounded by `--limit` like a summary,
so read History by following `next` with `--all`. Chat lists the same page with
`collie_run` and `"list": true`, taking the same filters as `all`, `status`, `limit`,
`fields`, `after` and `since`.

## Discover what is available

The environment is the source of truth for which workflows exist and what they take — a
user or project layer may have overridden any of them.

```sh
collie --json workflow list
collie --json workflow show implement
collie --json persona list
collie --json persona show implementer
collie --json workflow check          # validate every layer, without starting a run
```

A workflow is a TypeScript module — see [the SDK](sdk.md) — and `list` returns those under
`modules`, each read as `show` reads one: what you are shown is what would start. A Markdown
workflow an older Collie left in your layer is neither listed nor run; `collie doctor` names
it.

`workflow show <id>` gives the module's public id, the layer and file it came from, each
input with its strategy and its schema (a `default` there is what an input left out takes),
the names the host settles beside your input, the schemas of its result and its failure,
and what its definition declares, under `metadata`, its `path` of Steps among it:

```json
{
  "ok": true,
  "data": {
    "workflow": {
      "id": "implement",
      "title": "implement — build the plan, review it, fix until nothing blocks",
      "layer": "shipped",
      "path": "/home/you/.collie/workflows/implement.workflow.ts",
      "inputs": [
        {
          "name": "plan",
          "required": true,
          "strategy": "work-source",
          "schema": { "type": "string" },
          "limits": []
        }
      ],
      "options": [{ "name": "branch", "meaning": "Branch selection for mutating work, …" }],
      "success": { "schema": { "type": "string" }, "limits": [] },
      "error": {
        "schema": { "$ref": "#/$defs/WorkflowErrorEncoded" },
        "limits": []
      },
      "metadata": {
        "hints": { "plan": "work-source" },
        "selectable": ["feature", "…"],
        "path": [{ "id": "build", "title": "Build" }, "…"]
      },
      "broken": null
    }
  }
}
```

`limits` names each place the drawn JSON Schema constrains less than the module's own
schema does — a projection limit, not an invalid schema. `broken` is the sentence a module threw
when it was constructed, and null when it did not.

The same reading answers `collie_definitions` over MCP and Pi, and fills the `needs_input`
refusal you get from `run start` when a required input was not given — so every door names
the same file, the same schemas and the same diagnostics.

`workflow check [<workflow>]` loads each module, constructs it and typechecks it against
the SDK declarations, without starting a run, taking an agent or opening a worktree. It
reports three different things and keeps them apart: `problem(s)` is what stops it running,
`drawn without:` is a projection limit, and `ok, not typechecked` means no compiler was
installed in that directory — never silence. Where the `effect` installed there is not the
host's, as after an upgrade, it provisions the toolchain again before typechecking. It
exits non-zero for problems, so it fits a pre-commit hook.

## Write one

```sh
collie --json workflow create tally                 # your own layer
collie --json workflow create tally --layer project # this project's
collie --json workflow fork implement --layer user --name ours
```

Both write `<id>.workflow.ts` where a run will find it, return its path, and never write
over a file that is already there. `create` writes the smallest definition that runs;
`fork` writes one that spreads the original's definition under the new id, so everything it
does not name is still the original's. Both then provision the authoring setup beside the file —
`package.json`, `tsconfig.json`, `collie.d.ts` — merging what it needs into a
`package.json` or `tsconfig.json` you already have, and installing the toolchain with the executable's own embedded Bun. With no network on a
first use the answer says `toolchain_unavailable`: the module still runs, and nothing was
typechecked.

Then: edit it, `collie workflow check <id>`, `collie run start <id> --input …`.

## Start a run

```sh
collie --json run start <workflow> --input k=v [--input k=v …]
collie --json run start <workflow> --inputs-json '{"goal":"ship it"}'
```

| Flag              | What it does                                                                |
| ----------------- | --------------------------------------------------------------------------- |
| `--input k=v`     | Repeatable. The names come from `workflow show`, plus `branch` (below).     |
| `--inputs-json`   | Every input at once, as one JSON object.                                    |
| `--decide s=t`    | Refused: a Run asks its questions when it reaches them.                     |
| `--task <id>`     | Continue that Task instead of starting a new one, as `task list` prints it. |
| `--onto <branch>` | The branch its merge request merges into, as `--input onto=`; see below.    |
| `--title <t>`     | What a new Task is called, instead of a name inferred from the work.        |
| `--verify <json>` | Repeatable. A check Collie may run to prove it, as one `verify.json` entry. |
| `--harness <h>`   | The harness this Run's agents run on, over the workflow's own preference.   |
| `--model <m>`     | The model this Run's agents run on, over the workflow's own preference.     |
| `--effort <e>`    | The effort this Run's agents are asked for, over the workflow's own.        |
| `--attach <file>` | Repeatable. A file to give the Run — see [Attachments](#attachments).       |
| `--request-id`    | Idempotency key — see [Retrying safely](#retrying-safely).                  |

A start of a merge request whose workflow follows merge requests, with that setting on, is
claimed by the merge request and your forge login: a second start, from any door and with
any inputs, answers the Run already following it with `fresh: false` and `followed`, the
merge request's id (`gitlab.example.com/mk/project!7`). See [Following it to an
approval](using.md#following-it-to-an-approval).

`--harness`, `--model` and `--effort` reach every agent the Run starts, and its children,
without the workflow doing anything for them; a piece of work that names its own still
wins. They are resolved together before anything starts, so a model the harness does not
take is `invalid_input` naming what it would take. [Which agent does the
work](sdk.md#which-agent-does-the-work) is the whole order.

### Attachments

```sh
collie --json run start plan --input goal="the picker is cut off" --input then= --attach shot.png
collie --json run steer <run-id> "this is what it does now" --attach after.png
collie --json run action <run-id> carry-on --input work="still cut off" --attach log.txt
```

`--attach` names a file to give the work, and is repeatable on `run start`, `run steer`
and `run action`. A relative path is resolved against where the command runs; the CLI
sends the absolute path and uploads nothing, so the file has to be on the host's Machine.
The host copies each into the Run's own `runs/<id>/attachments/` — a copy, never a link —
before its first step, or for a steer before the message is delivered, and every step's
prompt lists the Run's attachments with their paths
([`sdk.md`](sdk.md#what-every-step-prompt-is-given)). A steer's message gains an
`Attached: <path>` line for each file it brought. A Run started from another — a
follow-up, a child, an implementation of a plan Run — starts with copies of that Run's
attachments. Two files of one name and different content are both kept, the later under a
short sha256 prefix.

A path that does not exist, is not a regular file, cannot be read or is larger than
100 MB is `invalid_input` naming it, before anything is claimed: no Run, Task, worktree or
workspace is made. The files are part of the request: at the host, the same request id with other
attachments is `RequestConflict`, and with the same ones it is the same Run. The CLI
answers a `--request-id` it already has a receipt for from that receipt, before the host
is asked — but only to the same request, so a retry with other attachments is refused
rather than answered with the first Run. They are not
an Input, so the Workflow's own input, and with it the execution, is the same either way.
The operation's line in the Run's audit trail, kept in `host.db`, names each file under `asked`, by the
name the Run keeps it under and the path it came from. Chat's `start`, `followup`,
`take_offer` and `deliver` actions take the same paths as `attachments`
([ADR-0046](adr/0046-an-attachment-is-uploaded-once-and-belongs-to-the-run.md)).

### A workflow saved as a module

An id a TypeScript module claims is that module's, and `run start` starts it on the local
host rather than as an orchestration of agents — no flag says which, because what an id
runs is what is saved for this project ([`sdk.md`](sdk.md#where-a-module-lives) is where
that is). An id whose module will not load is refused by that file, and an id no module claims is a
workflow this installation does not have.

A module's inputs are schemas rather than text, and they are settled before a Run, a claim
or an execution exists — so a value one of them refuses costs nothing to refuse:

- **`--input k=v` is what a human typed.** It is tried as text first and read as JSON only
  where the schema will not take text. `--input count=3` is the number `3` for a number,
  `--input labels='["a","b"]'` is the list for a list, and `--input ref=12` is the string
  `"12"` for a string-or-number union, because text wins where both would do.
- **`--inputs-json` is typed, and settles what text cannot.** `false`, `0`, `[]` and `null`
  survive it; `--inputs-json '{"ref": 12}'` is the number where the text was the string.
- **Missing is absent, not empty.** An input nobody gave is one the module never sees, so
  an optional one stays optional and a required one is named back to you rather than
  quietly becoming `""`.
- **What it refuses names the field**: a value its schema will not take is `invalid_input`
  saying which input and what it takes, and an input the module needs and nobody gave is
  `needs_input` carrying each missing field's schema — fill them in and retry with the same
  `--request-id`, and it is still one Run.
- **The host's own names never reach a module's input.** `branch`, `task`, `workspace`,
  `repo`, `outcome`, `risks` and `previous` are options Collie supplies; a module may not
  declare one, and asking for an outcome a module always proves is refused rather than
  recorded as something it will not deliver.

`collie verify -- <command>` records against a module's Run as it does
against any other: the same collector, the same binding to the tree the command ran on, and
the same refusal for a directory that is not that Run's. A module can ask for one itself,
but only for one of the Run's checks: those it started with, or one named since with
`run intent verification` or chat's `set_verification`.

A module may be made of other modules. A child is a Run of its own — `run list` has it,
`run show` says whose it is, and the Task it belongs to is its parent's — and it is started
by the same lookup a front door uses, so a project that overrides that module overrides
what its parents run. [`sdk.md`](sdk.md#a-workflow-made-of-other-workflows) is how one is
written.

The Run it starts is shown, listed and waited on by the same commands as any other, and
`--request-id` deduplicates it the same way — the claim goes to the host, so the retry is
the same Run there too. `--goal` and `--constraint` seed the Run's [Intent](#intent);
`--decide` is refused rather than accepted and dropped, since a module asks its questions
when its work reaches them.

The picker asks for exactly what the module declares, in the way its own schema allows: a
closed set is a menu of the values it takes rather than a text box, and an input the module
attached a strategy to is worked out from this checkout and its Task before anyone is asked
for it. [ADR-0018](adr/0018-a-native-run-is-a-run.md) and
[ADR-0019](adr/0019-a-strategy-not-a-field-name.md) are why each of those is the way it
is.

#### Answering, holding and steering one

`run show` says what a module's Run is waiting on and what is set over it, and the ordinary
commands do the rest — whichever door you come in, it is the host that settles it:

```bash
collie --json run answer <run-id> yes --decision keep [--request-id <id>]
collie --json run hold <run-id> [--request-id <id>]
collie --json run release <run-id> [--request-id <id>]
collie --json run stop <run-id> [--request-id <id>]
collie --json run resume <run-id> [--request-id <id>]
collie --json run steer <run-id> "check the migration too" [--to builder] [--request-id <id>]
```

- **`--decision` names the question** where a module is waiting on more than one; leave it
  out and the one open question is answered, and being asked for is refused where that is
  not exactly one. A value the question does not take is refused with what it does take;
  one it takes is taken in any case, so `YES` answers `yes`.
- **One answer settles it.** A second is refused with what the Run already has; the same
  `--request-id` again is the same answer rather than another.
- **An agent's question is answered the same way.** A Claude agent Collie launched that
  calls `AskUserQuestion` is told its question is on its Run and ends its turn. Each
  question is a decision named `ask-<operation>-<n>`, numbered from 1 in the order asked.
  Its options are solutions with ids `1`, `2`, … and the option label as the title; the one
  whose label ends ` (Recommended)` (Claude's own marker, which Codex and pi agents are told)
  comes first, without the marker, and each option's description is its detail. It takes an
  id or a title, and refuses other words with the titles: free words go to the agent as a
  steer instead. A question with no options takes any words. Once
  every question of that one call is answered, from here, the card or chat, the answers
  go to the agent together as its next message, each as the title picked:
  `Your question <header> is answered: <title>`.
- **A question short of standard is repaired once.** To standard is exactly one recommended
  option among at least three, single-select, no two titles alike. A call with a question
  that falls short is not posted: Claude's hook denies it and pi's tool returns, each with
  what is missing and how to offer distinct paths (proceed, defer, change approach); a
  Codex agent, whose tool has already returned, is sent the same text as a `repair`
  Delivery. The call after a repair is posted as asked, and a question in it still short
  carries a `shortfall` saying what it lacks. While one is open, the step's Output
  budget is paused. One still open when the step's Output comes is closed with
  `closed: <operation> finished before it was answered`, and nothing is sent
  ([ADR-0062](adr/0062-an-agents-question-is-asked-on-its-run.md)). A human's message to
  that agent supersedes its open questions instead: an answer to one is refused and never
  sent, none is asked again, and Collie's next prompt to it no longer waits on them. A
  question no step is
  waiting on — the Run finished, parked, or the agent between steps — is put on its Run
  and its answer sent back all the same, numbered under the work it was given last. One still
  open once its agent is gone is closed with `closed: <agent> is gone`. With no host
  running for the state directory, nothing can put it on the Run, so the agent is let ask
  in its pane instead. A Codex agent's question tool returns at once and leaves the agent
  `done` rather than `blocked`, so Collie reads its questions from the App Server it runs
  that agent through and puts them on the Run the same way, with compaction off too. pi has no question tool, so a pi agent a Run launches is given Collie's
  `ask_user_question`, which takes `AskUserQuestion`'s questions and puts them on the Run
  the same way, and says the same. Native chat's pi has none: the human is in its pane.
  While a question is open, the next step's prompt or a repair to that agent
  waits as one to an agent in a dialog does, and goes once the answers have.
- **A control reaches one Run.** Its siblings and the host carry on. A control over a Run
  whose module is not loaded here is recorded and says so, naming the file to repair,
  rather than reporting a success nothing can stand behind.
- **`run stop` parks the Run and stops its agents where their work runs.** A Codex
  agent's turns run in the App Server Collie started for it, so its stop drains that
  server, interrupts every running turn on it, a sub-agent's included, and waits thirty
  seconds for the server to be gone, then two more for what it started. Agents are
  stopped one after another, and a stop already under way for the same agent is waited
  for first. Nothing is signalled twice, however often it is stopped. Only an agent that is
  then **Quiet** has its pane closed and is reported as stopped; Claude, Pi and OpenCode
  run in their panes, and closing the pane is their stop. An agent that is not Quiet makes
  the stop fail, naming the agent, its thread and turn ids, its server's endpoint and pid,
  and how far it got (`submitted`, `acknowledged` or `failed`); its pane stays open and
  its record is kept ([ADR-0059](adr/0059-a-stopped-agent-is-stopped-where-its-turn-runs.md)).
  The Runs it started are stopped the same way; unrelated terminals stay running.
  `run resume` clears the stop and picks the Run up again, giving work whose agent has
  gone to a new one — once the agent it replaces is Quiet. A restart beside a Codex turn
  that has not stopped parks instead, with `parked` naming the agent's thread, turn and
  server, and starts nothing; resume again once that server has stopped. A resume answers
  once the Run has taken up its work, not when it next waits, and a `run release` answers
  once the release is recorded, while the Run wakes behind it. A stop that lands
  while an agent is being started stops that agent too, so the stop leaves none running.
  It also reaches an agent whose start core never admitted: its App Server is stopped to
  Quiet the same way, though its pane, which Collie never learned, stays open.
  On a Run that has already finished, a stop only stops its live agents: no control is
  set, the status stays what it finished with, and with nothing alive it says nothing was
  running.
- **A Run parks itself when its agent's pane will not take a prompt.** Core answering
  `agent_blocked` for ten minutes leaves the Run `suspended`, with `parked` in its view —
  and in `run show` — saying what held, for how long, and where the prompt is. `run resume`
  hands that prompt to the same agent rather than starting another.
- **A Run never waits for its checks.** Where nothing written down names any, its agent
  names them before it builds with `run intent verification`, through the host, and Collie
  runs them at the gate without asking anyone
  ([ADR-0055](adr/0055-a-run-never-asks-to-run-its-checks.md)). A Run parked at the old
  evidence gate by an earlier build goes on with `run resume`.
- **A Run's agents are core terminals in its recorded checkout**, labelled with their
  Run and Task. A stop closes only those exact Incarnations, after proving their work
  Quiet. If the checkout is gone, the Run parks and names what must be restored.
  Resuming does not move a Run to another checkout.

- **`run steer` says something to the Run's agent** through the one sender, with the same
  incarnation and harness-capability checks as every other delivery. With no `--to`, it
  goes to the agent whose step is active, else the builder; `--to builder|reviewer|planner`
  or any role a launch records, such as `implementer`, names a role and `--to <agent>` an
  agent, and `--operation` still names one by its operation; one that reaches nobody is
  refused with the Run's agents and their roles ([steering](steering.md#who-a-steer-reaches-and-what-it-says-came-of-it)). It
  tells you whether the agent was seen to take it: `Delivered to <agent> (observed: <how>).`,
  or `Sent to <agent>, not observed.` with how to go to its pane, and `data.observed` and
  `data.how` say the same. An unproven `now` mode keeps the message durably until the agent
  is idle, returning `data.queued: true, data.delivered: false` with an explicit queued
  receipt. The host submits it automatically without answering any Run Choice. A message
  with no words, once credentials are taken out, and no attachment is refused and
  supersedes nothing. Other messages not sent are `operation_failed`, with why. The agent sees who sent it on its
  first line. A message whose typed form would pass 3 lines or 700 characters is kept whole
  as a file in the Run's `attachments/`, the agent is told where to read it, and the
  receipt says to ask for an action auto mode must clear in a shorter message
  ([steering](steering.md#the-paste-budget)). A finished Run's live agent takes one as a running Run's
  does, whether or not its module is still loaded. It carries out nothing:
  `collie steer` is still the only thing that proposes an action, and a proposal still
  names its exact payload to be confirmed.

[ADR-0021](adr/0021-one-host-answers-for-a-run.md) is why each of those is the way it is.

A module that has an agent do its work opens a tab and starts one on the harness, model and
permissions this installation is configured for, with the compaction controls every agent
Collie starts gets. What it was actually sent and what it wrote are files under the host's state
directory — `agents/<run>/<operation>.prompt.md` and `.json`, with the repair beside them —
so an Output that could not be used can be read rather than reconstructed. An Output the
workflow's schema refuses buys exactly one rewrite from that same agent, and a second
unusable one parks the Run at its Step with the reasons named. Correct the file, or not,
and `run resume` it: the file is read again, and one still unusable gets one more rewrite.
[ADR-0020](adr/0020-an-agent-is-launched-once-and-its-output-is-decoded.md) and
[ADR-draft-a-fixable-failure-parks-its-step](adr/draft-a-fixable-failure-parks-its-step.md)
are why.

### Tasks

A **Task** is the work itself and its Runs: a plan, implementation, review and release.
A fresh start about a Task's recorded branch or merge request joins that Task; where
several Tasks have it, the first wins. Otherwise a fresh start creates a Task. Chains,
follow-ups and resumes stay in their Task, and a Run that joins by its work has no parent.

Continue other work explicitly with `--task <id>`:

```sh
collie --json task list
collie --json run start review --task task-1a2b3c4d --input target=worktree
```

Queue a Task before any Run exists with `task create`, then start into it by id:

```sh
collie --json task create --instruction "Make the refunds page say when a duplicate arrives"
collie --json run start implement --task task-1a2b3c4d --input goal="Make the refunds page say when a duplicate arrives"
```

A queued Task keeps the instruction as it was written, shows on the board under
**Queued** with no Run to open, and has no checkout of its own: the start that gives it its
first Run selects the Workflow and the checkout, and the Task takes that placement then.
One `--request-id` is one Task, and the same start request is one Run, whichever retries it.
A create answered once answers the same Task after its Project is archived, and the same
request naming another Project is refused, so neither a retry nor a reuse files a second
Task.

`--onto <branch>` on `run start` or `task create` names the branch the work merges into,
in place of the default branch, for a Workflow that takes one (`plan` and `implement`).
The Run's branch is cut from the target branch's head on origin. Integration merges it, the
review reads the diff against it and its merge request targets it. A Task created with
`--onto` gives it to every Run started into it that names none, and the same Task asked of
a Project onto another branch is a Task of its own. A recovery or child start that names
no target inherits the preceding Run's target, including one read from its merge request
after its checkout has been removed. A replayed child invocation keeps the target it was
admitted with. A plan with a named target reads its approved checks from that branch on
origin and passes them to its chained build. A child whose target differs from the one its
parent was admitted for, such as a build whose plan learned its target from a merge
request, reads that branch's checks instead, keeping any of its parent's it does not name.

Admission requires an exact branch name that origin lists, even in a checkout that tracks
only the default branch. If the branch is missing or origin cannot be read, the refusal
names the branch. Admission is refused if the forge cannot supply an inherited target.
A Run without `onto` uses the target of its merge request when it has one. A target reads
whichever is newer of Collie's own fetch and `origin/<branch>`, so a plain `git fetch`
counts. Integration
waits as `remote-unavailable` while the forge cannot supply that target.

`task list` gives the Task id, label and its Runs. Historical `workspace` fields remain
readable; no external workspace is created.

### A Task's plan and its Activity

A Task's plan is its own: a queue of revisions kept on the Machine that owns the Task, never
the Markdown a Run works in. `task_edit_spec` appends one, and it names the revision its
editor saw as `base_revision`: an edit that names an older one is refused with the current
revision and changes nothing, so the editor keeps their draft and reconciles it. An edit may
carry a `rationale`, which the revision shows beside it. Its text is read for the
**Objective** and **Done when** headings and for a `## Tickets` section, one `### <number>:
<title>` per ticket with the plan's own `**Blocked by:**`, acceptance criteria and after-merge
lines; an edit that writes no tickets keeps the ones the revision it edited had.

`task_adopt_plan` takes a Run's plan directory as an immutable copy: the spec, every ticket and
their digests are stored with the revision, so the Run refining its own files later cannot
change what was adopted, and the same ticket identity survives across revisions. Rewriting an
adopted plan on a Run goes through that Run's usual refinement, not through the Task.

An agent reaches all of this through `collie_do`'s `task_edit_spec` and `task_adopt_plan`, and
writes on the Task with `task_post` (a comment), `task_decision`, `task_challenge` (which names
the `decision` it disputes) and `task_resolve` (which names both the `decision` and the
`challenge` it settles). Activity keeps every post with its author, time and source, one copy
per source fact, in the order it happened; a Run's start, an amendment and an adoption are
added as they happen, keyed by the fact they record, so a replay adds nothing.

Each Run admitted for a Task keeps the plan revision and the briefing it was admitted with.
That briefing is given to every agent of the Run, and an amendment later leaves it as it was:
an older Run still opens what it was asked to do. An amendment is delivered to the Runs still
working on the Task at their next decision or work boundary; nothing is interrupted.

`taskContext` is the record's read: the current spec, any revision by number, two revisions
compared, and a page of Activity oldest-first with the count of what is older than it.

### Projects

A **Project** is a place on one Machine's board that Tasks are filed into. Each Machine owns
the Projects it made: `project create` names one on this Machine, and every other Project
command names a Project **id** it answers for, so the same id on another Machine is another
Project.

```sh
collie --json project create --name Payments
collie --json project list
collie --json project star --project project-1a2b3c4d
collie --json project archive --project project-1a2b3c4d
collie --json project restore --project project-1a2b3c4d
```

`star` and `unstar` change the order a sidebar lists Projects in, never whether a Task
belongs to one. `archive` puts a Project away without touching its work: its Runs carry on,
its Tasks stay on the global board, and an open question among them is still visible there.
`restore` brings the same Project back, with its id, so nothing is re-filed.

A Project may name one repository. It never bounds which Tasks the Project takes: it is what
a Project's backlog, suggestions and README read.

```sh
collie --json project create --name Collie --repository https://github.com/cego/collie.git
collie --json project create --name Payments --repository git@gitlab.example.com:cego/payments.git --linear https://linear.app/cego/project/payments-v2-3f2a1b9c8d7e
collie --json project repository --project project-1a2b3c4d github.com/cego/collie
collie --json project repository --project project-1a2b3c4d ~/work/collie
collie --json project repository --project project-1a2b3c4d --clear
collie --json project repositories
```

A repository is given as an HTTPS or SSH remote URL, as `host/path`, or as the path of a
checkout (absolute, `~/`, or relative to where you run the command), which is read through
its `origin` remote. If `..` follows a symlink, it refers to the target's parent directory.
The forge identity uses the lower-case host and path. Collie drops the
URL's port and the `.git` suffix, so `https://GitHub.com/Cego/Collie.git` and
`git@github.com:cego/collie` are both `github.com/cego/collie`. Use HTTPS URLs with an
empty username and SSH URLs with an optional login name. Collie refuses remote URLs with
passwords, query strings, or fragments. Collie reads `host/path` and SSH shorthand
(`host:path` or `user@host:path`) as remote names even when a local directory has that
name. Prefix an ambiguous checkout path with `./`, as in `./github.com:local-checkout`.
You can retry a remote from any working directory. Retry a relative checkout path from the
same working directory, even if the checkout has moved.
A host that is neither GitHub nor GitLab (`github.com`, a
host with `gitlab` in its name, or the configured GitLab host) is refused `operation_failed`
with that reason, and nothing changes. The board's Project carries `repository` and its `forge`
(`github` or `gitlab`).
`project create --linear` links the Linear project in the same operation, by the same checks as
`link-linear`: a Linear project that cannot be linked, or a repository that is refused, creates no
Project. `project repository` names a repository, or another one, and `--clear` names none;
give one or the other.
`project repositories` walks the [Projects root](../CONTEXT.md) when asked and lists each
checkout under it whose `origin` is on GitHub or GitLab: its `path`, `repository`, `forge`, and the
`project` (`id`, `name`) that names it, an unarchived one first, when one does.

```sh
collie --json project shared-branch project-1a2b3c4d "Checkout v2"
collie --json project shared-branch project-1a2b3c4d Payments --branch feature/payments
collie --json project shared-branches project-1a2b3c4d
```

`project shared-branch <project> <name>` names a [Shared branch](../CONTEXT.md) of a Project
with a repository, in that repository's checkout under the Projects root. Its branch is
`--branch`, else `feature/<slug of name>` (`feature/checkout-v2`). Where origin already has
the branch it is adopted where it stands and nothing is pushed; otherwise the default branch's
head, freshly fetched, is pushed to it. The Project keeps it in `shared_branches` (`name`,
`branch`, `created_at`, `by`: the Actor that named it), and the answer's `note` says whether
it was pushed or adopted and at which commit. Any Actor may name one, `project_shared_branch`
through `collie_do` included; it is audited under that Actor. It is refused
`operation_failed`, with the reason and nothing pushed or recorded, for a Project with no
repository (set one with `project repository`), a repository with no checkout under the
Projects root, a name or branch the Project already shares, the default branch itself, a name
git refuses as a branch, or an origin that cannot be read or refuses the push.
`project shared-branches <project>` reads each one when asked, never on a clock: its `name`,
`branch`, `target` (the default branch), `behind` (`count`, and the newest ten `commits`
on the target it lacks, each `sha`, `subject`, `at`) and `trial`, a merge of the target into
it: `clean`, `conflicts` with the `files`, or `unavailable` with `why`; `tasks`, each Task whose
work goes to the branch, with its `task`, `mr` and `state` (`merged`, `open` or `none` when it
has no merge request yet); `final`, the `task` and `mr` of the shared branch's own Task, the
one [`shared-branch`](workflows.md#shared-branch) Runs form, or `null`; and `ready`, true once
every Task is merged in and `behind` counts zero. It fetches into
Collie's own refs and merges with `git merge-tree --write-tree`, so no checkout, index or HEAD
moves; git older than 2.38 reads `unavailable`. A branch that cannot be fetched reads
`behind: null` and says why in `trial`. `--json` returns the host's `sharedBranches` RPC
payload as it is, and `capabilities` reports `sharedBranches: true`.

```sh
collie --json project suggestions
collie project create --suggestion repo:github.com/cego/payments
collie project dismiss-suggestion linear:7d1c0e52-0000-4000-8000-000000000002
```

`project suggestions` lists the Projects this Machine suggests from its unsorted Tasks
(see [Suggested Projects](using.md#suggested-projects)): each one's `key`, `name`, `tasks`, and
its `repository` and `forge` or `linear` (`id`, `name`, `url`) when it has them. The key is
`repo:<host/path>` or `linear:<Linear project id>`. The board's Projects payload carries the
same list as `suggestions`, sent again whenever it changes, and `capabilities` reports
`projectSuggestions: true`.
`project create --suggestion <key>` makes the Project with the suggestion's name, repository
and Linear project (`--name`, `--repository` and `--linear` override them) and moves the
suggestion's Tasks in during the same operation, each against the membership the host read.
A Task moved elsewhere meanwhile stays there and the answer names it as skipped. The Project
keeps `origin` (`suggestion`, `by`, `auto`, `moved`: the Tasks it took in), and the
board's Project carries it. `project dismiss-suggestion <key>` stops suggesting that key; the
dismissal is kept with who asked and when. A key no longer suggested is refused
`operation_failed` by both, and nothing changes. Creates and dismissals of one key are carried
out one at a time, so of two at once only the first acts. Chat's `collie_herd` lists the
suggestions after the board's cards.
While the Suggested Projects setting (`projects.create_suggested`) is "ask me", both are
carried out only for the human: Desktop, the CLI on a terminal, or chat carrying the human's
words. An agent, or the CLI in a script, is refused `operation_failed` with that reason. Under
"create them" any Actor may, and the host creates each new suggestion itself as `collie`, with
`auto: true`, unless a Project was ever created from its key or names its repository or Linear
project.

```sh
collie --json project backlog --project project-1a2b3c4d
collie --json project backlog --project project-1a2b3c4d --after <next>
collie --json task intake-issue --issue '#12' --project project-1a2b3c4d
collie --json task intake-issue --issue https://github.com/cego/collie/issues/12 --distinct
```

`project backlog` reads a Project's backlog on the host that keeps it (see
[A Project's backlog](using.md#a-projects-backlog)). It answers `source`: `{kind: "linear",
name, url}` for a linked Linear project, else `{kind: "issues", repository, forge, url}` for its
repository's open issues, else `null`. Each of its `items` has `ref` (`PAY-12` or `#12`),
`title`, `state`, `url`, `assignee` when Linear names one, and `task` (`installation`, `id`,
`name`) once it was taken in. `next` is the cursor for `--after`, or `null`; Linear pages by 50
and a repository's open issues come in one page. When the source cannot be read, or there is
none, `unreadable` carries the `reason` and the `fix`, and `items` is empty. `capabilities`
reports `projectBacklog: true`, and chat reads the same answer with `collie_backlog`.
A Linear item whose Task was taken in also carries `finished`: `mrs`, each merge request of
the Task that is not closed unmerged with its `id`, `url` and `state` (`open`, `merged`,
`in-prod`, or `tagged` with its `tag`); `going`, whether a Run of the Task is still going;
`verdict`, `finished`, `waits` or `unjudged`; and `why`, the first of "Its Task is on
<Machine>", "<Forge> could not be read: <reason>", "No merge request yet", "Merge request still
open", "Merged, waits for production", "No production environment and no release tag" (unjudged)
and "A Run is still going" that holds, or for a finished one "In production" or "Released in <tag>". The
text output prints each row's verdict and `why` under it (see
[A Project's backlog](using.md#a-projects-backlog) for when an issue counts as finished).
The answer's `suggestion` is the pending Proposal to move the finished issues, and `moved` is
the newest one confirmed: its `at`, the `state` name, and each `issues` entry Collie moved,
with its `id`, `ref` and `canMoveBack`, false once it has been moved back. `collie confirm
<id> --hash <hash> --skip 1,3` moves all but the actions at those indices (from 0, in the
order of `suggestion.issues`), which are settled `skipped` with "left as it is"; `skip` is
refused as invalid input on any other Proposal, and the hash still binds the whole of it.
`collie act '{"kind":"linear_move_back","issue":"PAY-12"}'`, at a terminal or from chat carrying
your words, moves an issue back to the state it had before Collie moved it, by its `id` or
`ref`; it is refused, naming the state, once the issue is no longer in the state Collie set,
and an agent's is refused. `capabilities` reports `finishedIssues: true` on a host that does
all of this.
`task intake-issue` takes a GitHub or GitLab issue in, as `task intake` does a Linear one: by
its URL, `host/path#n`, or `#n` against `--project`'s repository. It reads the issue, queues a
Task with no Run whose instruction is its reference, title and URL, files it in `--project`,
and answers its `installation` and `task`. The same issue again opens the Task it already has
on this Machine; `--distinct` makes a separate one, and the first stays the one the backlog
shows. An issue the forge does not give is refused `operation_failed` with its reason, and
nothing is queued.
File or move a Task with `task file`, which names the Project and the Machine that owns it:

```sh
collie --json task file --task task-1a2b3c4d --project project-1a2b3c4d
collie --json task file --task task-1a2b3c4d --project inst-1a2b3c4d:project-1a2b3c4d
collie --json task file --task task-1a2b3c4d --project project-1a2b3c4d --expected 1
collie --json task file --task task-1a2b3c4d
```

A bare `--project` is this Machine's own; `<installation>:<project>` names a Project another
Machine owns, and the Task keeps that reference whoever owns the Task, so it shows in that
Project's scope on every board. A Project another Machine owns is asked there over the paired
route: an unreachable Machine answers `unavailable`, changes nothing, and the same filing can
be tried again. A Project that is archived answers `archived`, and an id nothing has heard of
answers `missing`.
Without `--project` the Task is left unassigned. `--expected` is the membership the board
showed as `membershipSeq`; a filing that names an older one is refused `operation_failed`
with `details.result: "stale"` and the membership that won, so two operators moving the same
Task cannot silently undo each other. Filing the same Task where it already is answers
`already`, so retrying a batch files only what did not land. A request sent twice answers what
it answered the first time, so a retry after a move nobody saw cannot move the Task back —
except an answer that named an `unavailable` entry, which is no answer at all: the retry asks
that entry again and leaves the ones that landed where they are.
`task follow --task <id>` keeps a Task in the Following filter of both the global board and
its Project's board; `task unfollow` drops it. Following is the operator's interest, not a
decision: a followed Task stays in whichever section its state puts it in.
`task archive <id>` takes a Finished Task off the board now rather than after its Done-days,
and `task restore <id>` brings an archived Task back; each undoes the other:

```sh
collie --json task archive task-1a2b3c4d
collie --json task restore task-1a2b3c4d
```

Archive takes only a Task the board draws under **Finished**: one that has landed, with no Run
going or asking. Any other Task is refused `operation_failed` with what it still owes or is
doing, such as the merge request still open, the Run asking, or a Run that joined, was
steered or whose agent changed state since the board last drew it, and stays on the board, so archiving never hides open work. A Flock chat
finds an archived Task by its bare id on the Machine that has it, so it can restore it. An Unseen Task can be archived. Archiving an archived Task, or restoring
one still on the board, changes nothing and succeeds. A restored Task is worked out again from
its facts and, if it is still Finished, stays its Done-days counted from the restore.
A Run's agent is refused `task_archive` and `project_archive` through whatever it uses,
`collie_do`, a proposal it carries out, or this CLI: it reads repositories and trackers, and an instruction planted there
could take work out of your sight before you saw it. Every other front door, a chat acting on
your word included, can archive a Task, and every front door, a Run's agent too, can restore.
A Project is archived only by you or by a chat carrying your words: any agent, a Project's
Manager included, is refused with the harm named, since archiving a Project ends its Manager's
terminal and an agent could so remove the oversight over its own work.
`task changes --task <id>` lists a Task's merge requests, each once with every Run that opened
or targeted it (a Run that did both is listed under both), the Runs whose bare number names no
repository, and each review report with the revision it recorded. It reads the Machine that
owns the Task; agents and chat read the same through `collie_task_changes`.

Each Run beside a merge request also says what it did to it, in `did`
([ADR-draft-a-run-records-what-it-did-to-each-merge-request](adr/draft-a-run-records-what-it-did-to-each-merge-request.md)):

- `opened` with `heads` means the push journal records that the Run opened the merge
  request. When a Run has no push journal entries, Collie infers `opened` from the Run's
  legacy `merge-request` record. That record can also come from updating an existing
  merge request. An inferred `opened` has no `heads`.
- `pushed`: it pushed to a merge request it did not open. A full publish onto an existing
  merge request is a push, though its `relation` still reads `opened`;
- `none`: it was given the merge request and pushed nothing to it;
- `not-recorded`: it was admitted before its host began recording pushes and has no push
  record, so Collie cannot know whether it pushed.

`heads` lists each head the Run pushed there, with its time, oldest first. A push is recorded
when a publish's `git push` succeeds — `run publish`, `--push-only` included, or a
Workflow's own publish: one line in the Run's records with the merge request's id (none while
the branch has no merge request), the branch, the head, the time and whether that publish
opened the merge request. A failed push records nothing, and no older Run's pushes are
filled in. A Run that pushed to a merge request no record of it names is listed in that
merge request's `pushers`, with `did: opened` where its own publish opened it, and a
merge request Runs only pushed to is listed with no `runs`. Collie resolves the publish ref
before screening commit messages and uses that commit for the push and its journal entry.
The text agents read uses `did` to show `opened it`, `pushed it` with short heads,
`no change`, or `pushes not recorded`. If `did` is absent, the text uses `relation`.

A Project's **description** is the human's own context for it, in markdown, at most 32,000
characters. `project describe` writes the whole text, from `--text` or `--file`, and an
empty text clears it; `project show` reads it with its revision, who wrote it (the Actor's name, such as
`human:<request>` or `chat:<request>`) and when, and
the proposals to change it that wait for you:

```sh
collie project describe --project project-1a2b3c4d --file payments.md
collie project describe --project project-1a2b3c4d --file payments.md --base 3
collie --json project show --project project-1a2b3c4d
```

Each write is the next revision. `--base` names the revision you read, and a write over a
newer one is refused with that revision, its author and its time, so neither writer's text is
lost. Only a door that speaks for the human writes it: a terminal, Desktop, or chat carrying
what the human just said. An agent, and a script whose standard input is not a terminal, is
refused with nothing written, and told to propose the whole new text instead, through
`collie_propose` and one `project_description` action naming the Project, the text and the
revision it read as `base`, with its reason as the interpretation. Only a door that speaks
for the human can accept it with `collie confirm <id> --hash <hash>` or substitute your
wording with `--text`. Any Actor can use `collie decline <id> --hash <hash>`, leaving the description
unchanged. A proposal whose `base` the description
has since moved past is refused `stale_base`, and one whose text, or your wording, is over the
limit is refused `too_long`; either stays pending, and nothing is written. An empty `--text`
clears the description. A `project_describe` may name the prefill its text came from as
`source`, `readme:<repo>` or `linear:<project>`, as Desktop's About does; the next write
without one clears it. An agent reads the description with `collie_project`, naming a Project
another Machine keeps as `<machine>:<project>`; a Project's chat writes and proposes it on the
Machine that keeps the Project.

A `project_create` may carry the Project's first `description`, and the `source` it came
from, under the same rule: a door that speaks for the human writes it as revision 1, and an
agent is refused with nothing created and told to create the Project without one and propose it.

A Project keeps **artefacts** of its own, given to every Run in it: files and links that
belong to the work rather than to one Run. Anyone attaches one, human or agent, through
`collie_do`'s `artefact_register`, `artefact_seen` and `artefact_unseen` with `project`
in place of `run`, or Desktop's `artefactRegister` with `project`; it is kept as a
snapshot on the Machine that keeps the Project, registering the same path again with
changed bytes is its next revision, and a Run's cleanup never removes it. `collie_artefacts`
with `project` lists them and reads a revision by id, and `project show` and
`collie_project` name them. `artefacts` search leaves them out unless it names the
Project, or asks for every Project's with `projects`. Only the human removes one, with
`collie_do`'s `project_artefact_remove` `{project, id}` from Desktop or chat carrying what
the human said; an agent is refused with nothing changed. A removed artefact
leaves the Project's list, search and the next Run's briefing, while its revisions still read
by id, and anyone brings it back with `project_artefact_restore`.

An agent reaches all of this through `collie_do`'s `project_create`, `project_set_repository`, `project_star`,
`project_unstar`, `project_archive`, `project_restore`, `task_file`, `task_follow`,
`task_unfollow`, `task_archive`, `task_restore`, `task_chat`, `manager_open`, `manager_set`, `manager_rotate`, `manager_undo`, `manager_tell` and `manager_reply`, which take the same ids and are carried out by the Machine that owns them. Labels come from the work and existing Task
labels, and do not decide membership. A label you change is left alone.

```sh
collie project manager project-1a2b3c4d
collie project manager project-1a2b3c4d --set agent=codex/gpt-5.5 --set effort=low
collie project manager project-1a2b3c4d --set "fallbacks=claude/sonnet, pi"
collie project manager project-1a2b3c4d --set effort=
collie project manager project-1a2b3c4d --set default
collie project manager project-1a2b3c4d --set routine=next --set quiet=22:00-07:00 --set check-in=2h
collie project manager project-1a2b3c4d --set release=automatic
collie project manager project-1a2b3c4d --pause
collie project manager project-1a2b3c4d --rotate
collie project manager project-1a2b3c4d --grant heal=ask --grant past_usage=ask --grant merge_shared=ask
collie project manager project-1a2b3c4d --log --json
collie project manager project-1a2b3c4d --log --before log-41
collie project manager project-1a2b3c4d --undo log-42
collie act '{"kind":"stop","run":"run-1a2b3c4d"}' --why "it retries a dead endpoint" --evidence run-1a2b3c4d
collie project tell project-1a2b3c4d "Refunds wait for Friday's release."
```

`project manager` opens the Project's Manager on the Machine that owns the Project, or finds
the one already live, and answers its terminal, harness, model, effort, the `hc attach`
that opens it, and its grants, each `own`, `ask` or `locked` for the three that stay yours ([Project Managers](using.md#project-managers)). With `--set` it edits this
Project's override of the `manager.agent`, `manager.effort` and `manager.fallbacks`
settings instead: `agent` names a harness or `harness/model`, `fallbacks` a comma list of
the same, `effort=` with no value drops only the override's effort (an override left
empty is removed), and `default` drops the override so the settings decide again. A name no harness
answers to is refused with nothing changed. The override is the Project's `manager` field in
`project list`; a live Manager moves onto it when its turn ends. `--rotate` starts it on a
fresh session seeded with its Project's handover, once its turn ends or at once if idle (if
paused, once resumed), and is
refused alongside `--set`, `--pause` or `--resume`. `routine=warm|next`,
`quiet=HH:MM-HH:MM|none` and `check-in=off|30m|2h` set when it wakes, `release=manual|automatic`
sets the Project's Release policy (default `manual`; only you, or chat carrying your words,
may set `automatic`, while anyone may set `manual`), and `--pause` and
`--resume` stop and restart its wakes and check-in ([when it wakes](using.md#project-managers)).
`--grant <kind>=own|ask`, repeatable, sets what the Manager does on its own for `start`,
`follow_up`, `heal`, `answer`, `past_usage` and `merge_shared`, leaving the other grants as they
are, and answers with every grant; `merge_default`, `release` and `stage` are refused, since they
are always yours ([what a Manager does on its own](using.md#what-a-manager-does-on-its-own)).
An agent may set a grant to `ask`; only you, or chat carrying your words, set one to `own`.
`--log` reads the Project's [Manager log](using.md#the-manager-log), each act its Manager
carried out on its own with its receipt and undo, newest first, 20 at a time. With `--json`,
`entries` holds the page and `count` is the total across all pages. When more entries remain,
`older` gives their count and `next` gives the entry id to pass to `--before <entry>`.
`--undo <entry>` carries out the entry's undo as you, under the usual checks, once. Collie
refuses a second undo, an entry with no undo, a target that has moved on (a Run already
stopped, say) or an undo that would change nothing. The entry stays as it was.
`collie act`'s `--why` and repeatable
`--evidence`, and `collie_do`'s and `collie_propose`'s `why` and `evidence`, are kept on a
Manager's entry; the `why` is also the audit line's `reason`, for a proposal and an act alike.
`project tell` wakes it now with the words and what is held for it, and is refused while it
is paused. The actions are `manager_open {project}`, `manager_set {project, agent?, effort?,
fallbacks?, default?, wake?: {routine?, quiet?, checkIn?}, paused?, grants?: {<kind>: own|ask}}` (`effort: null` and
`quiet: null` clear them), `manager_rotate {project}`, `manager_undo {project, entry}`, `manager_tell {project, words?}` and `manager_reply {to, words}`, which puts a Manager's
reply in the Flock's News.

An agent's commands retain their Run's Task scope, with related Runs reachable through
lineage and explicit references. `COLLIE_AGENT`, then `COLLIE_RUN`, identifies the caller;
no old Herdr pane environment is required. A human outside an agent's scope can reach
every Run. Mutating Runs still get git worktrees of their own, keyed by branch; a Task
groups work and does not isolate files.

The task half of the branch also names the run itself — its `slug`, and so its agents, its
tab and its row on the board — so what `run show` calls the run and what the checkout is on
always say the same thing. The login is left out of it: it is the same on every branch you
generate, and spending the slug's length cap on it would make two long plans one row.

It is ignored by a workflow that changes nothing.

**An agent's start names everything.** `run start` infers and routes nothing: that is the
[Launch flow](using.md)'s, for a human. Run inside a git checkout, the start has named that
checkout. Anywhere else it has to carry `--input workspace=<absolute path>` or
`--input workspace=projects-root`, and without one it is `needs_input` listing the
checkouts under the [Projects root](../CONTEXT.md) to choose from. Every Input the workflow
declares has to be given too, an optional one as an explicit empty string
(`--input plan=`): the prompt then says it was not given rather than leaving it out.
An Input hinted `internal` is the exception: Collie sets it, so a start never asks for it.

`--input workspace=` is the host's, not the workflow's, and it says where the checkout
comes from. `new` retains the request for a separate checkout, made through git; it opens
no external workspace. An absolute path is an existing checkout the Run starts from.
`projects-root` roots the run at the Projects root, which is not a repository: a workflow
that makes no checkout, like `plan`, works there, and one that cuts a worktree, like
`implement`, is refused because there is nothing to cut it from. It is decoded before
anything exists: any other value is `invalid_input` naming it, and so is `new` for a
workflow that makes no checkout. Nothing chains it on: an `implement` that a
`plan`, an `architecture` or a `review` starts is placed by its own declaration, in the
same task
([what a run does to your repository](using.md#what-a-run-does-to-your-repository)).
`--workspace <directory>` is a different thing: it roots the run at that directory.

A workflow that builds on a worktree of its own, started from a directory that is not a
git checkout, is refused with `invalid_input` naming that directory, before a run, a
worktree, a workspace or an agent exists.

Examples:

```sh
collie run start review --input target=https://gitlab.example.com/acme/app/-/merge_requests/2 --input plan= --input proves=
collie run start review --input target=https://github.com/acme/app/pull/30 --input plan= --input proves=
collie run start review --input target=worktree --input plan= --input proves=
collie run start implement --input plan=ENG-123 --input recovery= --input onto= --input then=
collie run start plan --input goal="one registry" --input then= --input onto= --input workspace=projects-root
collie run start revert-merge --mr https://gitlab.example.com/group/project/-/merge_requests/<iid>
```

`--mr <ref>` is a shorthand for `--input mr=<ref>` on a Workflow that takes one, such as
[`revert-merge`](workflows.md#revert-merge).

`plan` takes `goal`, `then` and `onto`. `then=implement` builds the plan as soon as its tickets are
written, with nothing asked of anyone; empty, its end menu is asked
([`plan`](workflows.md#plan)). `implement` takes `plan`, `recovery`, `onto`, and `then`. Leave
`recovery=` empty for new work; an explicit follow-up supplies the finished Run it recovers.
`then=release` releases
its merge request on a human's go, `finish` ends at the merge request, and empty asks
([`implement`](workflows.md#implement)). A typed start neither reads nor saves the
[Reach](../CONTEXT.md) the board and chat remember: what `--input then=` says is all it goes by.

A start that leaves anything out comes back as `needs_input`, one entry per missing field:
what it means (the field's own description, else what its strategy is) and the facts that
would fill it — the target inference would pick in this checkout for a diff target, the
plan directories of finished Runs for a work source, and the checkouts under the Projects
root for `workspace`:

```json
{
  "ok": false,
  "error": {
    "code": "needs_input",
    "message": "review needs \"target\", \"plan\", \"proves\". Nothing is inferred for an agent's start: give every Input, an optional one you leave empty as \"\".\n- target: …",
    "details": {
      "workflow": "review",
      "inputs": [
        {
          "name": "target",
          "meaning": "The change to review: mr:<iid>, mr:<host>/<group/project>!<iid>, mr:github.com/<owner>/<repo>#<n>, a merge request or pull request URL, <owner>/<repo>#<n>, branch:<base>...<head>, or worktree",
          "facts": ["mr:acme/app!2 (open merge request !2)"],
          "question": "review — an MR, a branch diff, or the working tree — target?",
          "required": true,
          "schema": { "type": "string" },
          "limits": []
        }
      ],
      "requestId": "33c306ee-…"
    }
  }
}
```

Retry with the same `--request-id` once you have the values.

## Watch a run

```sh
collie --json run wait <run-id> --follow
collie --json run wait <run-id> --timeout "10 minutes"
collie --json run wait <run-id> --until attention
collie --json run wait <run-id> --until ready
collie --json run wait <run-id> --until needs-human
collie --json run wait <run-id> <run-id> --until attention
collie --json run wait <run-id> <run-id> --all
collie --json run show <run-id>
collie --json run list --status live
collie --json run output <run-id>
collie --json run output <run-id> --full --path <path>
collie --json run read <run-id> log --start 100 --count 100
collie --json run read <run-id> diff:src/app.ts --search 'TODO|FIXME'
collie --json run change-diff <run-id> --mr <mr> --file src/app.ts --start 201
```

`run output` summarises each Output the Run wrote: its `path`, `step`, `verdict`,
`summary`, number of `findings`, and `read`, the command that prints that Output whole.
No body or diff is in the summary. `--full` prints every Output whole, as `run output`
did before, and `--path` narrows either to one Output.

`run read` reads one of a Run's references by line: `log`, `review`, `diff:<path>`,
`evidence:<name>`, `plan:<file>`, `verification:<id>`, or the `log` reference
`collie verify` answers an agent with. `--start` is the first line, counted from 1, and
`--count` how many (200 by default). `--search <pattern>`, a regular expression, answers
instead the matching lines from `--start` on, up to `--count` of them, each with the line
before and after (`before`, `after`; `null` at either end). Every answer states `total`, the
item's line count, `from` and `to`, the lines it covers, `complete`, true when nothing after
`to` was left out, and `next`, the `--start` that reads on, or `null`. An item that is not
text is refused as `invalid_input`; a registered artefact's bytes are read with
`run artefact read`. A Run the caller's Task cannot reach is refused as `run_outside_task`
by the same rule as `run show`. In chat and MCP, `collie_run` and `collie_artefacts` with
`run` and `ref`, and `start`, `count` or `search`, answer the same, with the calling agent's
Run's Task as the caller's Task; `collie_artefacts` with
`id` and `revision` reads a text revision by line, and any other one, or one given an
`offset`, as base64 parts as before.

`run change-diff --mr <mr>` reads the exact diff of a merge request the Run opened or
targeted, as GitLab or GitHub has it at its newest head, or at `--head`: its base, start and
head, then `--count` of its files from `--start` (200 by default), each with its status,
counts and what the forge left out. With `--file` it reads that file's patch by line the same
way, cutting a line past 400 characters and saying how much it cut. Each page names the start
that reads on, and the head to pass to keep reading the same revision. `--mr` is the merge
request's URL or its id as `task changes` prints it; any other merge request is refused. It
asks the forge each time, from the Machine that owns the Run. Chat and agents read the same
through `collie_change_diff`. The Run's own branch patch stays `run read <run> diff:<path>`.

Without `--follow`, `run wait` prints one envelope when the run has ended — `complete` or
`failed`. A stopped or held run is suspended rather than ended, so a plain wait waits
through it. `--timeout` takes a spelled-out duration — `30 seconds`, `10 minutes`, `2 hours` — and
comes back as the `timeout` error code. Abbreviations like `30s` are refused as
`invalid_input`. A wait whose host is replaced under it reconnects and keeps waiting, and
one interrupted before it has an answer still prints an envelope: `operation_failed`,
"interrupted before it finished".

A Run is watched from the host's own stream: every update
is the whole current state rather than a change to apply, so a `wait` started long after
the work — or resumed after the last one was interrupted — reads where the Run is instead
of waiting for a notification that has already been and gone. `run show` lists the handoff notes the Run's agents left under its `handoffs/` directory,
by path (`data.handoffs`), and the replies it posted to reviewers, each with when, the merge
request, the comment's URL, whether it was `fixed` or `disputed`, and its body as posted
(`data.replies`). It names the module file the Run is on, and a
Run whose module has been deleted still reads, pending, with that file named: its history
is Collie's rows, and none of them went anywhere. `run list` shows those Runs beside the
rest; where the host will not start it says so and still lists the others.

A run that stops to ask a question is **not** ended, so a plain `run wait` waits straight
through it. `--until attention` is the wait that does not: it returns as soon as the run is
suspended — at a question, held, stopped or parked — or has ended, whichever comes first,
and returns immediately when that is already true. A Run that parked its own work while
its status is still `pending` counts too. `--until terminal` is the default spelled out.

`--until ready` returns once the Run is Ready to release (see `ready` below). When what is
missing can only be moved by a human — the Run is at attention, or it has ended and nothing
missing may still come by itself — it ends instead as `invalid_state`, naming what is
missing. `--until needs-human` returns at either: ready, or nothing will move without you.
Both ask the host for the Run's readiness every two seconds; the envelope they return
carries it as `data.ready`. A host that cannot say five times running, such as an older build, ends the wait as `operation_failed`. Any other value is `invalid_input`.

Given several Runs, `run wait` returns when the first of them meets `--until`, with that
Run's envelope as one Run's wait prints it: `data.run` names it and its state. With `--all`
it returns once every one has, as `data.runs`, one `{ "run": … }` per Run in the order
named; the first that ends as an error, such as `invalid_state` from `--until ready`, ends
the wait with that error. Each Run is watched from the host's stream, as one is, and
`--timeout` bounds the whole wait. There is no MCP tool that waits: a tool call blocked on a
Run would outlast the harness's tool-call timeout, so an agent or chat waits with this
command.

Answer what the wait returned with `run answer <run-id> <option> --decision <name>` — see
[Answer a question](#answer-a-question).

`--follow` streams instead of returning one envelope: one newline-delimited
`{"type":"status","run":…}` line each time the run's status changes, carrying the same
`run` object as `run show`, and one line for each other change, with the Run's id as `run`:
`{"type":"operation","operation":…,"agent":…,"state":"started"|"finished"}` for an agent's
Operation, which a Step may hold several of or none,
`{"type":"agent","agent":…,"operation":…}` when an agent is launched,
`{"type":"parked","reason":…}`, `{"type":"awaiting","on":…,"who":…}` when it starts
waiting for something that comes by itself, `{"type":"mr","mr":…}` when each merge request of
the Run's Task opens and `{"type":"mr","mr":…,"state":"merged"|"closed"}` when one merges or
closes, and `{"type":"ci","ci":…}` when the forge's pipeline changes state. Without `--json` each is
one line: `run-1a2b: operation 01-a.md finished`, `run-1a2b: parked: …`, `run-1a2b: CI running`,
`run-1a2b: merge request … merged`. Failures still arrive as a normal envelope — a timeout, or a
run the host could not watch — so a consumer reads each line as JSON and branches on
whether `type` is present.

`run show` is the Run as the host has it. Beside `run`, `data.ready` is Ready to release
for this Run — `ready`, and `missing[]`, each a `fact` (`succeeded`, `leads`, `mr-open`,
`not-draft`, `checks`, `ci`, `review` or `mergeable`), what is `said` of it, and whether it
is `settling`, may still come by itself — or `null` from a host that cannot say. A Run that
does not lead its Task's card is never ready. `data.flow` is the **Flow** of the Run's Task,
the same whichever of its Runs you asked for, and the same value its details carry to
Desktop: `lanes`, one row per Run of the Task, oldest first, with its `execution`, the
`startedBy` Run and Step of a child started into the Task, and its `nodes` — each Step's
`state`, the `wait` holding it up, the one fact line it `said`, its `attempts`, `questions`,
`ranOn`, the `link` to a child started as a Task of its own and, for a Step called per item
or round or a fan-out's Repo runs by `wave`, its `runs`; then `current`, the node the
leading Run's work is at, `null` once the Task has settled; and `release`, the merge
request's CI, Merged and furthest deploy, `null` until there is one, and for a Task of
several merge requests `releases`, one such row per merge request by wave, each with its
`mr` (its MR id) and `short`, `release` being the first
([ADR-draft-a-step-is-declared-where-its-work-is-written](adr/draft-a-step-is-declared-where-its-work-is-written.md)).
A Step's `links` are Runs its agents started, without expanding those Runs' Steps.
Each node's `usual` is a duration in milliseconds or null until three completed
calls exist on this Machine for the same Workflow and Step. The median uses the
last ten calls, counting each item and round separately. `long` is true while a
running call exceeds twice its usual time. `data.flow.notice` names that current
Step and its elapsed and usual times; it is null otherwise. These are observations
and do not change the card's section or sentence.

`pause` records who armed a pause and when, or is null. `notes` holds ids, authors,
times, text and read times (null until read). Chat and CLI can arm a hold with
`before`, deliver a note with `step`, or `withdraw_note` before it is read. A
failed resumable Step also offers `retry-noted`, a note followed by resume.
Their `link.asOf` is null for live local state, or the last admission or settlement
notice from a paired Machine. `run.linkNotices` records those deliveries on the started
Run, one entry per try; human output names undelivered notices. A missed notice is sent
again, unchanged, once the requesting Machine's link comes back, until it is delivered
or the link drops again.

Each node's optional `primary` names its first action and `actions` lists the rest,
without repeating it. A lane's `actions` are its own Run controls. `agent` names the
latest agent launched in that Step; open `questions` carry their Choice `id`, text
and options. A supplied forge address is in `url`. These are the same capabilities
Desktop draws, recomputed on every read. Their state-changing routes are:

| Action                | Route                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `retry`, `resume`     | `run resume <run>`; a linked Run's retry names `link.run`                                  |
| `answer`              | `run answer <run> <value> --decision <questions[].id>`                                     |
| `proposal`            | `confirm <proposal.id>` or `decline <proposal.id>`                                         |
| `continue`, `release` | `run release <run>`                                                                        |
| `hold`, `stop`        | `run hold <run>` or `run stop <run>`                                                       |
| `tell`                | `run steer <run> --operation <agent> <text>`                                               |
| `start`               | `run action <run> <offer-id>`                                                              |
| `follow-up`           | `run actions <run>`, then `run action <run> <follow-up-offer> --input <work-field>=<text>` |

`terminal` addresses `agent` in the inspector's live Terminal, through the bridge's
existing `focus` route and core's terminal stream. `open` follows `url`, or opens
the record named by `link`. A terminal Workflow error has no retry: the engine
cannot resume it. A resumable failed Step records its failure and parks, keeping
the completed work before it.

`log` and `evidence` open those inspector parts. A node's `log` is the one-based
line of its latest run's start marker in `log.txt`; each item or round carries its
own. `why` holds at most twenty lines of the failing command and output, or the
failure reason. `evidence` counts the Step's Verifications. Verification records and
RunDetail's verification list carry optional `step` and `place`, so another Step's
checks are never presented as this Step's proof. `RunDetail.logStart` is the first
absolute line in its bounded log tail.

Its `run` object carries:

| Field                                    | What it tells you                                                                                                                                                                                    |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runId`, `workflow`, `project`           | Which run this is, of which workflow, for which project.                                                                                                                                             |
| `task`, `parent`                         | The Task it belongs to and the run that started it, or `null`.                                                                                                                                       |
| `entry`, `registration`                  | The module file it was admitted on — named even once it is gone — and the name the engine registered it under.                                                                                       |
| `input`, `provenance`, `strategies`      | What it was given, where each value came from, and which inference each input carries.                                                                                                               |
| `options`                                | The host's own launch options: `branch`, `task`, `workspace`, `repo`, `outcome`, `risks`, `previous`.                                                                                                |
| `cwd`, `branch`, `workspace`, `worktree` | Where it works: its own worktree on `branch`, or the checkout it started from; a workspace of its own, or its Task's.                                                                                |
| `outcome`                                | What it has to prove.                                                                                                                                                                                |
| `created`, `status`                      | When it was admitted, and where the engine says it is: `pending`, `suspended`, `complete` with its `value` — the result as the workflow's success schema encodes it — or `failed` with its `reason`. |
| `waiting`                                | Every question asked, oldest first: `name`, `prompt`, `answer` (`null` while open), `shortfall?`, and `options`, recommended first, each `id`, `title`, `detail?`, `recommended?`.                   |
| `controls`                               | A `hold` or a `stop` someone set over it.                                                                                                                                                            |
| `parked`                                 | Why it parked its own work and what picks it up again, or `null`.                                                                                                                                    |
| `awaiting`                               | What it waits for that comes without anyone repairing anything: `on`, `who` acts (`null` for nobody) and `since`, or `null`. It is not attention, and `run wait` waits through it.                   |
| `diagnostic`                             | Why the engine could not be asked about it — a module that is missing, with the file named — or `null`.                                                                                              |

Beside `run`, `data.startedBy` says who started it, as the Run's record says it: "Started by
schedule `<name>` for <occurrence>", "Started from chat", "Started from Desktop", "Started
from the board", "Started from the CLI", or, for a child, "Started by <parent run> as
<invocation>". It is `null` where nothing recorded who did, and the human output prints it
under the Run's inputs.

`data.agents` lists every agent the Run started, in launch order: `operation`,
`agent` (its core name), and the `harness`, `model` and `effort` it ran on, read from the
launch records (`model` and `effort` are `null` where a launch recorded none). The human
lines say the same, one per agent: `  review  claude/opus xhigh`. An operation that reused a
running agent names the agent it reused. `from` is the choice the work fell back from, where
its **Subscription** was Exhausted or past the workflow's `upTo`, and `why` says which window
and when it resets; both are `null` otherwise
([ADR-0049](adr/0049-work-goes-to-an-agent-with-usage-left.md)). The human line then reads
`  review  codex/default (fell back from claude/opus: session 100%, resets 15:45)`. Where
nothing in the `fallbacks` chain had room, the work stays on its preferred agent with only
`why` set, saying when each Subscription resets:
`  review  claude/opus (nothing has room; claude/opus: session 100%, resets 15:45)`.

## The board

```sh
collie --json board
collie board
```

`collie board` prints the board the host serves
([ADR-0038](adr/0038-the-host-builds-and-serves-the-board.md)): every Task on this Herd's
board, in the order Desktop draws them: **Needs you**, **Ready to ship** (only the shipping
go remains), **Waiting on you** (ended work still owed), **Working** (`active` and `quiet`),
**Queued** (a Task with no Run yet), and **Finished** (landed), and inside each whatever
changed last first. `state: blocked` puts a Task in Needs you unless its declared shipping Go still holds,
and it means one of two things: a `decision` to answer, or an agent waiting for you in its
own pane — a harness dialog Collie cannot answer, or a run that parked because its agent's
pane would not take a prompt. The `sentence` says which, and for the second kind it says which pane. It is the same model the pane renders, so an agent
reading this and a human reading the board cannot be told two different stories about one
Task.

Beside `tasks`, the snapshot carries `projects[]`: each Project of the Machine serving it,
with its `installation`, `id`, `name`, `starred` and `archived` flags, how many Tasks are
filed into it (`tasks`), and how many of those need you (`needs`). Tasks in Needs you
and Ready to ship count once each, however many questions or ready merge requests they
carry. A `Projects` message follows a Snapshot when only the Projects
change, so an empty new Project reaches a reader without a Task changing.
Herd-wide, and never narrowed by which workspace you typed it in: one board per Herd
([ADR-0009](adr/0009-the-collie-tab-is-the-herds.md)). A Run belonging to no Task is a
Task of its own; a Repo run of a fan-out is its parent's `children` rather than a Task beside it.

| Field                        | What it says                                                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                         | The Task, or the Run's own id where it belongs to no Task.                                                                                                                                                                |
| `name`, `project`            | The two halves of the Task's label. No terminal ids.                                                                                                                                                                      |
| `herd`                       | The Herd the Task's workspace is in: an `id` in `herds` while that session runs. Absent for a Task recorded before it was kept.                                                                                           |
| `state`                      | `blocked`, `active`, `quiet`, `failed`, `stopped`, `abandoned` (a Run nothing drives and no agent works on) or `done`.                                                                                                    |
| `steps[]`                    | The pipeline across the Task's Runs, each `done`, `active`, `blocked`, `failed` or `todo`. A step that loops is one entry.                                                                                                |
| `sentence`                   | What is happening, in one plain sentence — no step names, counters or glyph codes. It names the round, the wave and the answer it resumed with.                                                                           |
| `age`, `at`                  | How long it has been going, and when it last changed.                                                                                                                                                                     |
| `drift`, `held`              | The one line each carries, or `null`.                                                                                                                                                                                     |
| `heldBy`                     | Who set the hold that stands — the front door it came through — and the reason given with it, or `null`.                                                                                                                  |
| `decision`                   | The question or proposal waiting on you, or `null`. One of the two ways into Needs you.                                                                                                                                   |
| `questions[]`                | Every question the Task's Runs have open, in the order the card asks them; `decision` is the first unless a proposal waits. Absent from an older host.                                                                    |
| `agents[]`                   | The live agents on it, its Repo runs' included.                                                                                                                                                                           |
| `children[]`                 | Its plan's repositories, in wave order: `repo`, its `run` (`null` until it starts), its `state` (`done`, `active`, `blocked`, `failed` or `todo`) and its `mr`.                                                           |
| `mr`, `mrState`, `branch`    | What it is building, where it can be read, and what the forge last said about the merge request; a single-repository fan-out's is its Repo run's.                                                                         |
| `disposition`, `landed`      | The newest Disposition recorded on any of its Runs, and whether everything the Task owes is settled and none of its Runs is going, which is Finished. Each of `mrs[]` says what `settled` it, or `null` while it is owed. |
| `ended`                      | When the leading Run ended, or `null` while it has not.                                                                                                                                                                   |
| `planReady`, `offer`         | A finished plan nobody has implemented, and the offer its card's first action invokes.                                                                                                                                    |
| `checks`                     | What checked an open merge request: `passed` or `failed` (with `name`) at revision `at`, `running`, or `unchecked`; else `null`.                                                                                          |
| `ready`, `readiness`         | Ready to release: the forge would merge it now on current-head evidence read within two merge-watch rounds. `readiness` names each fact missing, as `run show`'s `data.ready` does.                                       |
| `shipping`, `shippingMr`     | The host's next shipping action (`merge`, `stage`, `deploy`) and its merge request, or `null`. A ready Merge invokes Release; a declared Go uses the normal answer path. Both fields are additive.                        |
| `check`                      | The check Collie is running for the leading Run, as `collie run checks` gives `running` (with its `log` and `lastLines`), or `null`.                                                                                      |
| `reopened`                   | A finished Run whose agent took a steer after it ended: the `delivery`, the `agent`, the first line it was `told` and its `status` now; else `null`.                                                                      |
| `projectId`, `membershipSeq` | The Project the Task is filed into, qualified by the installation that owns it, or `null`; and the version of that membership a `task file --expected` names. `project` above stays the display label.                    |
| `following`                  | `true` where the operator follows the Task, so it is in the Following filter of its board. Absent from an older host.                                                                                                     |
| `run`, `runs[]`              | The Run a card acts on, and every Run of the Task.                                                                                                                                                                        |
| `phase`, `needs`             | Where the Task is in the loop (`planning`, `building`, `review`, `done`, [ADR-draft-the-board-is-the-loop](adr/draft-the-board-is-the-loop.md) D2); `needs` is `true` in Needs you. Absent from an older host.            |
| `flow`                       | The card's **Flow** strip: `glyphs`, the leading Run's then the Release row's, `release`, how many are the Release row's, and `current`, or `null`.                                                                       |

A fan-out finds its plan from its work source even where the kind was never recorded with
its input, as for an implement Run started from a plan's end menu: a plan directory is the
plan, so `children` lists every repository it names, those not started as `todo`.

## Credentials never go in a goal or a steer

Every operation that carries words to a Run — `run start` (its goal, Inputs and
constraints), `run intent set-goal` and `add-constraint`, `run steer`, `steer`, a follow-up,
`run answer`, and the same actions through chat and the board — has any credential-shaped
value replaced by its kind before the host records or forwards it. It is never refused for
one. The result says so in its text, and in `--json` as `redacted`: the kind of each value
taken out, `[]` or absent where there was none. Give an agent a credential through its
forge login instead ([Using Collie](using.md#credentials-never-go-in-a-goal-or-a-steer)).

## Answer a question

A run waiting on a question reports `status: "suspended"` and lists it in `waiting` with
`answer: null`. Relay the question and its options as written, then send the answer,
naming the question:

```sh
collie --json run show <run-id>                            # read waiting
collie --json run answer <run-id> "Implement now" --decision next-1 [--request-id <id>]
collie --json run show <run-id>                            # confirm it took
```

`--decision` names the question you are answering, so an answer that arrives after the run
has moved on cannot land on another one: a question already answered is refused with what
the run already has. Leave it out and the one open question is answered; with more than one
open, that is refused. The answer names one of the question's options by its `id` or its
`title`, ids first, in any case — `Yes`, `yes` and `YES` are the same answer — and is
recorded as that option's `id`. One it does not take is refused with the titles it does. A
second, different answer is refused naming who answered. `run show` lists the options
recommended first, with `(Recommended)` after that one's title and each option's detail on a
line of its own. A workflow's Choice of fewer than three options adds `Hold the Run` and the
command that does it, `collie run hold <run> --reason "held at question <name>"`: the Run is
held, nothing is answered, and the question stays open; on a Run already held it reads
`unavailable, Run already held`. A Choice that recommends none, or more than one, has a
`shortfall` saying so, shown as a `⚠` line. A refusal is `invalid_input` where your answer was
the reason, and otherwise `operation_failed` with the host's own sentence.

A message a human sends one of the run's agents while it waits — from the board, Desktop,
a terminal, chat with the human's own words, or typed into a Claude agent's pane —
supersedes the question: it carries
`superseded` and no answer, nothing lists it as waiting, and an answer to it is refused.
Only an agent that was messaged since may still answer it, as a planner told "go" does. Once
every messaged agent's work ends, and the run is neither stopped nor moved on, the question
is asked again under a new name with `revises` naming the old one; answer that one. A
further message supersedes that one in turn. A message is never read as an answer, even one
that is exactly an option. The board's question names the agent its steering entry reaches as `steer`: the agent
that asked it, or for a workflow's Choice the one `run steer` reaches with no `--to`; with
no such agent live, `steer.agent` is null and `steer.why` says to pick a solution or stop
the Run.

A run shows its question a moment before it stops to wait on it. An answer given in that
moment is recorded at once and handed to the run once it has stopped, so it cannot wake the
run out of a later park instead. Nothing else waits on that hand-over, nor on a merge request
wake for a run that is still working: another answer, or another run's wake, is never held
behind it. A hand-over the engine does not take within 30 seconds is logged, and the next
wake or host start makes it again.

## Stop and resume

```sh
collie --json run stop <run-id> [--request-id <id>]
collie --json run resume <run-id> [--request-id <id>]
```

`stop` parks the run where it is — at its next boundary, or inside the wait it is in. It
enters no further Step, files or comments on no issue, and ends a check the host or one of
its agents is running, with that check's processes; a resume runs the host's check again.
It closes its agents' panes, and those of the Runs it started, which is what stops them; the
workspace keeps its own tab. Only the process each launch recorded is closed, never another
under the same name, and a pane that will not close fails the stop and names the agent
still running. `resume`
asks the host to pick a suspended run up again. It re-enters the workflow's current code
and reuses every Activity already done, so completed work and its Outputs are kept and
never redone, and an agent still live is reattached to rather than started a second
time; one a stop closed is started again with the prompt it had, once its predecessor is
Quiet — otherwise the run parks again, saying which server may still be writing. A launch
that cannot say whether its agent started or was given its work — core refused or timed out
the start, could not list its agents, or the step's prompt did not go out — parks the same
way, naming the prompt file, since a resume lists core's agents again and takes up the
agent or starts it. The host
registers the modules as they are now and recovers unfinished admissions and recorded
answers, only for the resumed Run and the Runs it started, then clears the stop before
waking work. Calling `resume` without a recovery park (through the CLI, an action, chat or
MCP) on a child Run whose root Run is suspended or stopped resumes that root Run instead,
reviving and taking up the root and every descendant once, and the response names the root
Run; if the root is neither suspended nor stopped, `resume` addresses the child as before. Automatic
recovery and Heal resumes that target a specific park are unchanged and still address that
park on the named Run. Other Runs are left as they are: one on the same module that a host left
mid-work waits at its start, untouched, until its own resume or a `recover`. A restored module is picked up
without restarting the host.

Resume succeeds only when the host wakes suspended work or recovers this Run's unfinished
admission or unavailable module into the engine. It clears the old park note before work
starts; if work parks again, the new reason is shown. Take-up does not promise completion.
A Run already running, finished, failed, or still missing its module returns
`operation_failed` and a nonzero exit. A missing module's file is named. So does a stopped
Run whose merge request has merged, as its card reads the landing: the work is done, and
waking it could only redo answered Steps or give back a claim. It stays stopped, and
the refusal says so in every front door. A stopped Run whose merge request is open, closed
unmerged or absent resumes as before.
Repeating the same request returns its recorded result; a fresh request judges the Run again.
A stop, hold or resume the host has taken finishes even when its caller stops waiting, and
the same request asked while it runs gets that one result.
Delivery reconciliation remains explicit: `not-sent` permits one resend, while `sent` waits
for Output. An unresolved delivery stays uncertain.

A park whose cause rechecks can resume automatically. The host checks for the named CI job
at the parked head, an answering forge, origin listing the default branch (`git ls-remote
--exit-code`) after a fetch it refused while integrating, core listing its agents as a launch asks it to, a
clean Collie checkout, a delivery that has settled, or, for `predecessor-not-quiet`, that
nothing the agent a Fallback replaces left is still running, or, for `hand-over-stale`, that
the checkout's head and plan revision held still since they were last read, or, for
`agent-not-ready`, that core lists its agents again; its resume sends the same delivery under
the same id, which is the real probe, since only a send shows a terminal still starting. `delivery-unsettled` is set when an
Output reminder is held behind an earlier copy of itself whose fate nobody knows: the host
first settles that copy as sent where the agent's own submit record shows it landed, and
checks once more after a poll, and only then parks. It never gets a Heal. Rechecks start
after one minute and double up to one hour. Host startup, a peer reconnecting, or a matching
forge or pipeline update resets that wait to one minute. A forge that answered rate limited
with a reset time, to a recheck or to the host's own read of the merge request, is not asked
again until five seconds past that reset, whatever the backoff says. The resumed Step still
runs its own gate.

Automatic resumes use Actor `host` and request ids `recover:<run>:<park>:<n>`. A durable claim
lets a restarted host finish the same request. They leave Decisions, Holds, Stops, and work
on a superseded question alone, including controls on child Runs. At most two run at once
on a Machine, and none starts while it is Short of memory. After three automatic resumes
for one cause, another park for that cause needs you and lists the tries. A recheck park
stays quiet until then; recovery itself sends no notification.

`collie settings set recovery.resume false` turns automatic resume off across the Flock;
rechecks are still recorded. Set it to `true` to turn it on again, its default. Three failed
recheck rounds in a row raise one News item, `recovery-failing:<machine>`, which clears
after a successful round. A failed round resumes nothing.

A park's identity, `<cause>-<hash>`, is derived from the Run, its cause and the evidence that
cause is about: the head and job a CI cause rechecks, the delivery a `delivery-unsettled` park
waits on, and for any other cause the Step it parked in, the checkout's head and its words
with times, ids and counts left out. The park keeps it while it stays parked, however its
words change. A Run that parks again on the same evidence, after a restart, a resume or a
hand-over to the engine, is the same park; a changed cause or evidence is a new one. A park
recorded before identities were derived is given one when it next parks, and keeps the
Heals it already had.

A park that would need you, a needs-you cause or a recheck cause past its three resumes,
first gets a **Heal**: a Run of the workflow that declares `heals: true`, the shipped
[`heal`](workflows.md#heal) unless a project forks it. A park gets one when no Heal is
recorded for its identity, a claimed Heal that was skipped before it started not counting, or
when its last Heal said `diagnosis_complete: false`; a Heal
whose Output does not say reads as complete. The host starts it with Actor `host`, request id
`heal:<run>:<park>` (`heal:<run>:<park>:<n>` for the park's nth) and the input
`{ run, park }`, in the parked Run's Task, and
its record says which Run it heals. Its agent may read everything about the parked Run, and
may only `deliver` or `steer` to the parked Run's agents and `resume` it; the host refuses
every other operation from it, naming the Run it heals. It never answers a Decision, lifts
a Hold, undoes a Stop, writes code or merges. Three per Run; one runs
at a time on a Machine and none while it is Short of memory. No Heal starts for a Run with
a Decision, Hold or Stop, for a cause only a person can act on (`checkout-dirty-human`,
`login-missing`, `branch-force-pushed`), for a park of a Heal, or with
`collie settings set recovery.heal false`: those parks need you at once. Nor does one start
for `ci-failed`, `herdr-unavailable` or `agent-not-ready` once their three resumes are spent:
only the forge clears the one, a Heal's own agent launches through core, and no agent can
make a terminal settle, so they need you with their tries.

When the Heal settles, the parked Run's facts judge it, never its Output: out of the park is
`recovered` and raises one `run-healed`; still in it, or parked again for the same cause, is
`escalated` (`false-recovery` where the Heal said `resumed`) and needs you with its
diagnosis, actions and `needs_person`; a Heal that failed, stopped or parked is `failed` and
needs you at once. Its `finding` is kept on the line either way. Three `failed` Heals in a
row raise the same `recovery-failing:<machine>` News. The claim, start and judgement are
`healed` recovery lines under one `recoveryId`, so a restarted host neither starts a second
Heal for the park nor loses one.

Completed Heals from before issue reporting remain readable after an upgrade, with their
original findings unchanged. New healer output still requires the issue-report fields;
accepting an older recorded result does not waive that requirement for new work.

A judged Heal whose finding says `collie_defect` is reported on Collie's own repository,
github.com/cego/collie, whatever project the parked Run is in, by the host with its
GitHub login. The issue the healer named, else an open issue carrying the key's
`<!-- collie-finding: <key> -->` marker, else the issue this Machine already reported the
key to, is linked; a key new to that issue adds one comment with its marker. Otherwise a new
issue is filed with the healer's observation apart from its diagnosis, proposed fix and
regression, Collie's judgement, the build and the Run ids. Issue text is redacted and
checked like any Run's. A `false-recovery` Heal's finding, or one without its key, root
cause, fix or regression, is not filed. Each attempt is a `report` line in the parked Run's
`collie run metrics`, with its `publication` and the `issue` URL: `filed`, `linked`,
`not-filed` with why, `refused` (no login, an outage, a write the forge refused: nothing
was applied) or `uncertain` (a write with no answer, or a forge error, within two minutes;
a comment so sent is not sent again). `refused` and `uncertain` are tried again, from a
minute apart up to an hour, and on a host's restart, and an attempt that ends as the last
one did adds no line; every attempt lists the open issues first, so a filing that did land
is linked rather than filed twice. Reporting runs beside recovery,
three a round, and never holds it up. Findings kept from before a host could report them
are reported the same way, and their Outputs are left as they were.

A finished execution keeps its recorded result; `resume` does not reopen its steps. Use
the Run's follow-up action to continue unfinished work on the same Task and branch.

A workflow edited in a way that changes its shape has no promise of a seamless resume, and
not every such edit can be detected: begin new work where one will not carry on. A run an
older Collie recorded is read-only and is refused with what recorded it; `run start` begins
the same work again.

### End one agent

```sh
collie --json run end-agent <run-id> <agent> [--request-id <id>]
```

`end-agent` ends one agent of a live Run and leaves the Run where it is. It ends the agent
as `run stop` ends each of a Run's agents: it waits for the agent to be Quiet, closes its pane,
ends the processes it left running and clears its relaunch record, so neither a `resume` nor
core recovery starts it again. `data.ended` is false when the agent was already gone. It is
refused, ending nothing, for an agent that is not one of that Run's, one with a step going out
to it, and the agent at work on the Run while the Output it owes is still to come; stop the Run
for those. A steer to an ended agent is refused, as one to any closed agent is.

An agent whose part is accepted closes on its own once its Run launches another agent, or
suspends, parks or waits on a person. The agent `run steer` reaches with no `--to` stays
until the Run's next launch or the idle sweep, as does one a person typed into.

## Intent

A run's **Intent** is what it is for, what its work must respect, and what Collie may do
about it without asking; everything Collie says about drift is a comparison against one.

Every Run has one from the moment the host admits it, written before any of its work
runs, and a Run started from another — a child, or a follow-up offered on a card —
inherits that one's as it stands. `run intent` reads and amends it; `run intent
verification` names one of the run's checks through the host (below).

```sh
collie --json run start implement --input plan=./plans/steering --input recovery= \
  --goal "land steering behind the existing envelope" \
  --constraint "rule:protected_paths:src/**,test/**" --severity block \
  --constraint "no new dependencies"

collie --json run intent show <run-id>
collie --json run intent set-goal <run-id> "<goal>" [--request-id <id>]
collie --json run intent set-outcome <run-id> feature
collie --json run intent add-constraint <run-id> "<text>" --severity block
collie --json run intent remove-constraint <run-id> <constraint-id>
collie --json run intent authority <run-id> auto_correct=true --propagate
```

Version 1 is the workspace's defaults, then what the work source itself asks for, then
what `--goal` and `--constraint` named — later beating earlier where they name the same
constraint. For a plan directory the work source's ask is read from its `SPEC.md`: the
bullets under a heading matching `Requirements`, `Success criteria`, `Boundaries`,
`Constraints`, `Out of scope` or `Done when` become `warn` constraints carrying the file,
heading and line each bullet starts on; an out-of-scope bullet reads `Out of scope: <bullet>`.
A constraint is the whole bullet: it runs until a blank line, a heading or the next bullet at
its indent or shallower, and its wrapped lines and the bullets nested under it are joined
into it with single spaces. An Intent already seeded keeps what it stored, unless it
follows its own `plan/SPEC.md` as below. In a
Run on a worktree of its own, its `plan/SPEC.md`, written by its planner, is read the same
way at every work boundary: new bullets are added, dropped ones are removed, and a
constraint anyone but the plan removed stays removed. **No text ever grants authority** —
not a plan, not the repository, not a prompt.

`set-outcome` changes the [outcome](#outcomes) a live Run is held to: `feature`, `bug`,
`refactor`, `investigation`, `docs` or `migration`, or `unspecified` to clear it. Any other
word is refused with `invalid_input`, and so is a Run whose workflow always proves one kind.
Chat makes the same change with `update_intent`.

`--severity` pairs with the `--constraint` in the same position; a constraint given
without one is `warn`. A `block` constraint stops work; a `warn` one is reported.

A constraint spelled `rule:<kind>:<args>` is one Collie checks itself; anything else is
judged. The spellings:

| Rule                                         | What it holds the run to              |
| -------------------------------------------- | ------------------------------------- |
| `rule:protected_paths:<glob>[,<glob>…]`      | Changes stay inside these paths.      |
| `rule:branch_is:<branch>`                    | The run works on this branch.         |
| `rule:mr_target:<project>[:<iid>]`           | Its merge request targets this.       |
| `rule:output_field:<step>:<path>:eq\|ne:<v>` | A step's Output field reads this way. |
| `rule:command_exit:<name>:<code>`            | A named verification exits this way.  |

`authority` takes `k=v` pairs: `auto_correct`, `now_allowed`, `interrupt_allowed`,
`stop_allowed` and `exclusive_steering` are `true`/`false`; `max_corrections_per_constraint`
is a whole number. `auto_correct` is on by default and `auto_correct=false` turns it off for one
run; every other grant is off by default. On by default does not yet mean corrected: no
harness has proven attribution, so a correction also needs `exclusive_steering` until an
operator records it ([ADR-0037](adr/0037-collie-corrects-by-default.md)). A key that is not one of these is refused rather than stored. There is no model-call quota among them: how many calls a run
or the Herd makes, and what they cost, is recorded under `herd/<herdKey>/budget.jsonl` as
usage, and never used to refuse the next one. An Intent written by an earlier build with
`model_calls_per_run` still reads; the number decides nothing.

The one amendment that is not a `k=v` word is a check, a command Collie runs itself:

```sh
collie run intent verification <run-id> --name unit -- bun test
collie run intent verification <run-id> --name unit --remove
```

It is bound argument for argument — `bun test` and `bun test --bail` are two different
checks — and `--cwd` is `worktree` or a path relative to the run's cwd. Anyone may name or
withdraw one, the run's own agent included, and nobody approves it. A check whose name a
`rule:command_exit` constraint refers to is run once, at the run's finish, so that rule is checked against a result rather than against nobody having
looked. Every other verification the Run records is written by an agent calling
`collie verify`, and is recorded `by: agent`.

`--propagate` applies the amended Intent to every child run that is still going: the
child's own constraints are kept, the parent's are replaced, and anything the two disagree
about is reported rather than resolved. A child inherits its parent's constraints and goal
at birth, never its authority, which is per run.

```sh
collie --json run intent defaults show
collie --json run intent defaults add-constraint "<text>" --severity warn
collie --json run intent defaults remove-constraint <constraint-id>
collie --json run intent defaults set-authority max_corrections_per_constraint=3
```

Defaults are per workspace: every run started there begins with them.

## Talk to Collie

The Home's `collie-chat` terminal is an ordinary Claude Code (or Pi) session with Collie's role
and Collie's tools — that is where questions about the flock are asked, and it is
[docs/using.md](using.md#talking-to-collie-about-a-herd). From a terminal:

```sh
collie --json chat status
collie --json chat harness pi
collie chat status-line
collie chat status-line --install
collie chat context
collie --json tools list
collie --json tools call collie_herd
collie --json tools call collie_run --input '{"run":"<run-id>"}'
```

`chat status` says what is **running** and, separately, what is chosen for **next** time.
`chat harness` sets that preference: it never stops, replaces or summarises a conversation
already running, and it changes nothing about the harnesses your runs use. Claude Code is
the default, on an existing installation as much as a new one.

`chat status-line` prints `board selection: <name>`, or `board selection: none · whole
herd`, which is what Claude Code shows under the prompt so that chat and board agree on
what "it" means. `--install` is what `setup.sh` runs: it configures `statusLine` in your
own Claude Code settings — never `prepare.sh` — and leaves a
status line you already have alone, naming it instead. `collie doctor` reports which of
those it found. Where no core Herd can be identified, the command prints nothing.

`chat context` is the same fact for the conversation: the Home's Claude Code runs it as a
`UserPromptSubmit` hook, so each message you send carries one line naming the open card,
and nothing at all while none is open. Before that line it gives your Standing direction
(`standing_direction`), dated, while one is set. You never type it, and it is wired per launch —
nothing in your own Claude Code settings changes. A second hook beside it, `chat heard`,
hands each message you send to Collie's tool host, so what `collie_do` carries out that
turn is recorded with your words; the same command on Claude's `Stop` hook forgets them
when the turn ends, and a message from any other Claude session is not used.

`collie chat --task <id>` opens one Task's own chat in this terminal, as Desktop's
"Chat about this Task" does: a fresh Claude Code agent each time, seeded from the Task
context. Each message you send is posted to the Task as a note first, so the Task's next
Hand-over reads it, and the agent is given the Task context again with it (the
`chat task-turn` hook). A message that starts `[Collie Thread <thread>` is an agent's
question on a Collaboration Thread, and is not posted as yours. It runs in the Task's
own checkout when one of its Runs has a worktree on this Machine, and otherwise in a folder
of its own; a Project is never a directory.

`collie task chat <id>` asks the Task's host for the Task's chat in a core terminal
instead of this one. The host keeps at most one live per Task: it answers with the one
core already runs, or launches one, and either way prints the terminal's name, its harness
and model, and how to attach (`hc attach <id>-chat`). The launch is the one `collie chat --task`
makes, Claude Code with Collie tools, the Task context and the `chat task-turn` hook, in the
Task's checkout while one is on disk and otherwise in `task-chats/<id>` in the host's
state directory. Unlike `collie chat --task`, it outlives this terminal, and opening it
again reattaches to the same conversation. A Task this host does not have is refused
`invalid_input` and nothing is launched. Chat and agents (`collie_do`) take the
same `task_chat` action, and the host's audit records who asked. While the terminal is
live, the Task's board entry carries `chat`: its terminal, harness, model and the status
core reports for it (`working`, `blocked`, `idle`…); it is gone once the terminal ends.

`--workspace` says where to plan a Task that has no Run checkout on disk, read as an agent's
start reads it: a checkout's path, its directory name under the Projects root, or
`projects-root`. A checkout gets a planning checkout: a git worktree of it, detached at
the head of the branch `origin`'s HEAD names now (fetched first), in
`task-chats/<id>/checkout` in the host's state directory. It is never on a branch, so it is
never part of the Task's work, and the checkout it was cut from is kept beside it in
`task-chats/<id>/source`. A checkout whose `origin` cannot be read or fetched within two
minutes gets no planning checkout and no chat. `projects-root` runs the chat at the
Projects root and cuts nothing. A later `task chat` reuses the live terminal and the
planning checkout, and never cuts a second one; a Run's checkout on disk is used before
either. A `--workspace` that is blank, or names no git checkout's top directory, is refused `invalid_input` and
nothing is launched. The Task chat's prompt has it keep the plan in the Task spec with
`task_edit_spec`: an Objective, a Done when, and a `## Tickets` section of `### NN Title`
tickets, each with a `**Repo:**` line, a `**Blocked by:**` line where one applies, and
its acceptance criteria.

`--text` sends the Task chat words once it is open, starting one first when none is live,
through core's agent prompt, as typed. The text is a human's, from this command, Desktop or the
board: a Run's agent that sends `task_chat` with `text` is refused and pointed at
`collie_ask` to `task` ([Collaboration Threads](#collaboration-threads)). The Task chat's
prompt tells it that a message starting `[Collie Thread <thread>` is a build's question, and
to answer it with `collie_reply` on that Thread or hand it up with `collie_escalate`. A chat core still
answers `unavailable` while it starts is tried again every half second for up to a minute.
A request id sends the text once, however often it is retried.

```sh
collie --json task chat task-1a2b3c4d
collie --json task chat task-1a2b3c4d --workspace collie
collie --json task chat task-1a2b3c4d --workspace projects-root
collie --json task chat task-1a2b3c4d --text "Split ticket 02 in two."
```

`collie task start <id> [--revision N] [--workflow W] [--input k=v…]` hands a Task's spec
to Collie. The host writes that revision once as a plan in `task-chats/<id>/plans/<N>`: its
`SPEC.md` and one `issues/NN-<slug>.md` per ticket, with its `**Repo:**`, `**Blocked by:**`,
optional `**Domain:**` (`frontend`, `design`, `backend`, `devops`, `performance`, or `general`),
and acceptance criteria. A second hand-over of the same revision reuses it. The host then
starts the Workflow, `implement` unless `--workflow` names another, in the Task, through the
same start `run start` takes, with its work-source Input set to that plan. `--workspace`
places it; without one it goes where the Task planned (the checkout its planning checkout
was cut from), else `projects-root`. `--revision` is the one you read, the current one when
left out. The answer's `data` is `{task, revision, run}`. Each of these is refused
`invalid_input` and starts nothing: a revision that is no longer the current one (naming the
current one), a spec that is not ready (naming what is missing), and a Workflow with no
work-source Input.

A spec is ready when it has tickets, each with acceptance criteria and a `**Repo:**`, and
the Task has no unanswered challenge and no open decision. The board's entry for a Task with
no Run yet, or whose Runs were started from its spec, carries `handOver`: the current
`revision`, its `tickets` and `criteria` counts, `missing` in plain words (empty when it is
ready), and `started`, the Run started from that revision or `null`.

Chat and agents take the same `task_start` action. An agent's, or chat's without your
words, is not carried out: it is recorded as a proposal on the Task that never expires
and that only a human's `collie confirm` starts. A yes given after the spec moved is refused,
naming the current revision.

```sh
collie --json task start task-1a2b3c4d
collie --json task start task-1a2b3c4d --revision 3 --workspace collie
```

`tools` is the same contract native chat is given, and it is the whole of what chat can
reach. Claude gets it over a local MCP server (`collie mcp`, which you never type) and Pi
through a generated extension; this is the third way in.

| tool                  | What it does                                                                                                                                                                                                                                                                                          |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `collie_herd`         | Every run in the Herd, bounded, saying how many it left out, and each merge request of a card with several, with its state, readiness and wait                                                                                                                                                        |
| `collie_run`          | One run: its goal, constraints, the Choice it waits on and how to answer it, its answers with who and when, its result, the Runs it started, its merge request and branch, plan, findings, disposition, last log lines, cards and open drift, and Ready to release for each merge request of its Task |
| `collie_workspaces`   | The workspaces this session has (the Home marked as no checkout), the Tasks whose workspace is open, the Projects root, and each workflow with its Inputs                                                                                                                                             |
| `collie_task_changes` | One Task's merge requests with the Runs that opened, targeted or pushed to each, and every review report with its verdict, findings and the revision it recorded                                                                                                                                      |
| `collie_change_diff`  | One merge request's exact diff as its forge has it: a page of its files, or one file's patch by line                                                                                                                                                                                                  |
| `collie_receipts`     | What one run waits on the human for — its Choice and proposals — and what state each message to its agents actually reached                                                                                                                                                                           |
| `collie_definitions`  | The Workflows and Personas there are; one resolved and checked, or one Persona's body                                                                                                                                                                                                                 |
| `collie_installation` | What Collie needs, the defaults                                                                                                                                                                                                                                                                       |
| `collie_connections`  | Each Machine's service logins, accounts, absent or broken states, and fixes; `machine` keeps one Machine                                                                                                                                                                                              |
| `collie_news`         | What this conversation has not been told; reading it settles those items for the caller alone                                                                                                                                                                                                         |
| `collie_hold`         | Hold a run, or every unfinished run of a Task, until someone releases it                                                                                                                                                                                                                              |
| `collie_do`           | Carry out, at once, a board action or decision on a named run the human asked for                                                                                                                                                                                                                     |
| `collie_propose`      | Carry out the rest of what the human can ask for, with a request id that makes retries safe                                                                                                                                                                                                           |

The reads are Herd-wide and are never narrowed **implicitly**: no read is filtered by what
the board is showing or which card is open. The selection is an **input** a tool may be
given instead ([ADR-0012](adr/0012-the-boards-selection-is-an-explicit-chat-input.md)).
Chat is told it at each prompt, and `collie_run`, `collie_receipts`, `collie_hold` and
`collie_do` act on it when you name no run — saying which run that was, in the answer.
`collie_installation` is the one read that is not read-only: the installation checks
include a bounded `git fetch`, and it says so rather than letting a client assume.

Three of them write, and every one carries out what the human asked for in the
conversation, at once ([ADR-0011](adr/0011-the-conversation-is-a-native-harness.md)):
chat may do what they could do on the board themselves, because sending them to the UI for
it is chat obstructing the person it serves. What Collie wants of its own accord never
comes through these: the evaluator's proposals wait on the board, and chat asks in words.

`collie_do` takes the board's own actions on a named run — `stop`, `resume`, `release`,
`answer`, `deliver`, `followup`, `take_offer` and `start` — through the same closed union, the same
last-moment admission check and the same executors a confirmation runs. `take_offer` takes
one of a run's offers by the id `collie_run` lists, with what its own arguments take as
`inputs`, as `collie run action` does: the offer is decided again as it is taken, one the
run no longer makes is refused with why, and the answer names the run it started.

To `confirm` or `decline` a waiting proposal, use the id and hash from `collie_guidance` for
guidance, `collie_project` for a Project description or `collie_receipts` for a run. In Desktop
chat with several Machines, set `proposal` to `<machine>:<proposal id>` using the Machine
that listed it. Use `disposition` to record what became of a finished run's work.

`collie_do` answers a line per action saying what each one
came to. A kind outside that set is refused with the name of the tool that does take it:
amending an Intent, forking a definition, changing the defaults, keeping a run's checks for
its repository, a cleanup and an upgrade are `collie_propose`'s.

`collie_do` also accepts `request_id` for an explicit retry of the same action list, in both
Native chat and Desktop's Flock chat. Each action retains its request within that batch.
Flock chat reports a disconnected write as unconfirmed with an unknown outcome and returns
`Request: <batch id>`; inspect the Run or its receipts before retrying with that batch id.
It never automatically resubmits the write when the connection returns. A new id is new work.

A `start` names its workspace by id, label, a checkout's path on this Machine, or a
repository's directory name under the Projects root (or `projects-root`). A path that is no
directory here is refused as that, with the Projects root; any other name that matches
nothing says what was searched. A workspace inside Collie's state directory — the Home's —
is refused as Collie's own namespace, not a checkout
([ADR-0033](adr/0033-a-run-started-from-the-home-is-placed-not-asked.md)).

`collie_propose` takes the same closed action set a steer produces — `stop`, `resume`,
`hold`, `release`, `answer`, `deliver`, `start`, `followup`, `update_intent`,
`set_verification`, `remember_verification`, `clear_override`, `navigate`, `update_defaults`, `fork_definition`, `home_cleanup`,
`upgrade` — through the same `validate`, the same proposals journal and
the same executors. It executes the request immediately, with no separate confirmation.
Supply `request_id` and reuse it on retries to return the original receipt rather than
repeat the action.

With `escalate`, nothing runs until you answer. For a hard-to-reverse destructive choice,
an agent gives the Task id as `escalate` and puts the actions at the top level. They wait
under **Needs you** for your yes (`collie confirm <id> --hash <hash>`) or no
(`collie decline <id> --hash <hash>`). An agent settles a reversible technical choice with
`task_decision` itself.

A Manager can instead offer two to four choices. This example asks about one Task.

```sh
collie tools call collie_propose --input '{
  "interpretation": "The review is split",
  "actions": [],
  "escalate": {
    "task": "task-abc12345",
    "question": "Get another review?",
    "options": [
      {"id":"review","title":"Review","detail":"Ask the team on the Task.","recommended":true,
       "actions":[{"kind":"task_post","task":"task-abc12345","text":"Please review this change."}]},
      {"id":"wait","title":"Wait","detail":"Leave the Task as it is."}
    ]
  }
}'
```

Give either a `task` in the Manager's Project or its own `project` id. Give each option a
distinct id, title and one-line detail, and mark exactly one `recommended`. Only the options
carry actions. The reply and the Manager log show the question, choices, proposal id and
hash. The hash binds all the options and the revisions of all named Runs.

At a terminal, use `collie confirm <id> --hash <hash> --option review --words "Ask today"`.
The words are optional. Chat carrying your words can send `confirm` with `proposal`, `hash`,
`option` and optional `words` through `collie_do`. A yes without an option, including one
from an older Desktop, returns the choices and leaves the question open. A changed Run
requires fresh options. Decline as above to settle without choosing any option.

There is no arbitrary shell-command action for chat to run — but
`set_verification`, carried out in the same call with no yes, names a command Collie
spawns itself at the gate, outside any agent's permission rules, and it may be `sh -c`
anything. The merge request lists each check with its command, and that is where the human
reads it ([ADR-0011](adr/0011-the-conversation-is-a-native-harness.md#amended-2026-09-29-chat-may-choose-what-proves-a-run)).

`update_defaults` names the workspace whose new runs it changes, for the reason `start`
names one: defaults are filed per workspace, and the board carrying out a confirmation is
in the Home. Defaults set inside a Herdr 1 workspace were filed under that workspace and are
not read on core; set them again for the checkout. Its `text` adds a constraint in your own words, or names the id of the one to
remove — prose there matches no id, and is refused rather than reported as applied. A
proposal about the installation names no run, so the board draws it whichever row is
selected.

Settling is not in that set: there is no action kind that confirms, declines or
reconciles, so a proposal can never contain its own yes. Settling is a separate act, and
chat takes it as the human does — `collie_do` confirms against an id and hash, or
declines. Everything else a human can type, chat does too. The checks that prove a Run have tools of
their own: a `start` carries the ones chat chose as `verify`, `set_verification` adds or
withdraws one, and `remember_verification` keeps a Run's set for its repository's later
Runs. What no tool covers — setting a
Run's or the Herd's **authority**, reconciling, `collie verify`, `chat harness` — it runs
with the `collie` CLI, through the same validation and executors
([`AGENTS.md`](../AGENTS.md), invariant 1). `test/chat-parity.test.ts` walks the command
tree itself and fails on a command with no route, so this list cannot quietly fall behind.

A run it names that does not exist is refused rather than retargeted; an agent the run
does not have comes back as a question for you rather than being dropped. `start` takes a
`workspace`, so a launch asked for from the Home lands in the repository it is about
rather than in Collie's own namespace directory — and it needs no existing run.

Requests retain their origin (`chat:`, `cli:`, or the board). A `collie` command is a
human's (`cli-tty`) only at a terminal without a managed agent identity. A registered
`COLLIE_AGENT` is an agent; an unknown agent identity remains `cli`. Attribution is an audit record, not an approval requirement. Launches into Collie's Home state directory return
`needs_input`: choose the project with `--workspace` or `COLLIE_CWD` before starting work.
Legacy Runs rooted there cannot be resumed into the state directory; start a new Run
against the project instead.

```sh
collie --json steer "why is this on main?" --target run:<run-id>
collie --json steer "hold it and look at the branch" --target run:<id> --dry-run
```

A steer carries out your request about one run and returns execution results. A question
asking for an explanation is answered without changing the run. Use `--dry-run` to preview
actions without executing them. Suggestions triggered by background events remain proposals.

`--target` is required. Without one the call is refused with `target_required`: Collie does
not guess which run you meant from what you typed.

`--from <card>` binds the proposal to that card's revision, so confirming it after the
tree moved is refused rather than applied to different work. `--dry-run` prints what
Collie would propose and records no proposal.

```sh
collie --json confirm <proposal-id>
collie --json decline <proposal-id>
collie --json proposal reconcile <proposal-id> <index> --as applied|not-applied
```

`confirm` executes an existing proposal and `decline` refuses one. Optional
`--hash <content-hash>` checks that you are addressing those exact contents. Expired or stale-target proposals are still rejected.
Ordinary chat requests and steers do not need this command.

Actions run in order, each one re-checked immediately before it runs and journalled on
both sides. The first failure stops the rest. An action whose kind this build cannot carry
out is `skipped: executor_missing`. A failed or skipped action makes the envelope `ok: false`
and stops the sequence, instead of reporting success or running dependent actions.
Multiple Intent edits in one request use the same initial `base_version`; execution
advances that version for its own successful edits. Changes made by another request still
invalidate the stale snapshot.
An action that started and never settled makes the next
`confirm` refuse with `reconcile_required` until you say what happened to it.

```sh
collie --json run deliveries <run-id>
collie --json run deliveries <run-id> --reconcile <delivery-id> --as sent|not-sent
```

What has been sent to a run's agents. Explicitly settle an unknown delivery, or an
`unobserved` one a Run parked on, once you have checked whether it arrived; a timeout
alone never authorizes a resend. A parked step's prompt settled `not-sent` is sent once
more by `run resume` — see
[Delivery](steering.md#delivery).

## Carry on from a finished run

A finished run's status is never rewritten and its Workflow is never re-entered, but its
live agents still take `run steer` and `run stop`
([ADR-0041](adr/0041-a-finished-run-still-takes-steering.md)). New work with steps of
its own is a follow-up, and so is a request to an agent whose pane is gone: a steer to one
fails and names this route. What a Run offers to do next is its own declaration, so
carrying on is one of its offers:

```sh
collie --json run actions <run-id>
collie --json run action <run-id> follow-up --input plan="the docs change is still outside src/"
```

Use the IDs from the source Run. For example, on an investigation with three observations,
take the first two together and record why the third can wait.

```sh
collie --json run findings run-a
collie --json run action run-a implement-selected --input 'findings=["run-a-F1","run-a-F2"]' --request-id picked-1
collie --json run action run-a investigate-further --input 'findings=["run-a-F3"]' --request-id probe-1
collie --json run action run-a plan-this --input 'findings=["run-a-F3"]' --request-id plan-1
collie --json run finding run-a run-a-F3 --dismiss "Covered by the retry tests"
collie --json run finding run-a run-a-F3 --reopen
```

On success `data` contains `{run, findings}`, `{run, from, offer}` (the new Run, source
and offer), or `{run, finding}` (the disposition receipt). Each finding read includes
`id`, `status`, the underlying `judgement` and any `disposition` with `by`, `at` and
the dismissal `reason` or the take's `offer` and child `run`. Older records without
stamped IDs receive deterministic IDs when read. Single-finding offers (`investigate-further`,
`plan-this`) require exactly one actionable ID in `findings` and bind the child's `goal` on
the host from that finding's evidence, location and report reference (refusing extra `goal`
overrides or zero/multiple IDs). Retry with the same request ID and
arguments, including the same attachments in order.

Chat reads `collie_run` with `{"run":"run-a"}`. Chat's `collie_do` and the board's
`act` take the same actions, one request per gesture. For example, send
`{"actions":[{"kind":"take_offer","run":"run-a","offer":"implement-selected","inputs":{"findings":"[\"run-a-F1\",\"run-a-F2\"]"}}]}`.
To dismiss use `{"kind":"set_finding","run":"run-a","id":"run-a-F3","status":"dismissed","reason":"Already covered"}`
inside `actions`. To reopen use `"status":"open"` and omit the reason.
Selecting offers require an explicit nonempty list. A direct Implement start on a managed
findings directory with an omitted or empty list takes just the remaining actionable IDs.

A follow-up carries on its parent's work, so it runs on the parent's branch — in the
worktree that branch already has — and updates the parent's merge request rather than
opening another. `--input` is only what is left to say, under whatever name the follow-up's
workflow gives it (`plan` for implement); the board's **Follow up** asks for those words and
sends them there.

To take over a Run's work in a new Run, start the follow-up that hands over the Run's own
directory, then record the old Run superseded by the new one:

```sh
collie --json run action <run-id> follow-up --input plan="carry on from where it stopped"
collie --json run disposition <run-id> --as superseded --ref <new-run-id>
```

The new Run publishes onto the same merge request, so `task changes` reads it as a push there
and no second merge request is opened. The old Run's status stays what it was.

What makes a follow-up a take-over is its inputs, never its Workflow's name: a follow-up offer
with an input filled by the `run-dir` strategy (ADR-0019), which hands the new Run the old
one's directory, carries `takesOver: true` in the host's offers and on the board's.

A Task's Run list (the host's `taskRuns`) carries, on each Run with
a Disposition, its latest line as `disposition`: `kind`, `ref`, `at`, `by` and `note`, and
for a `superseded` line that names a Run this host has, the first such Run as `successor`, with the successor's
Machine name as `machine` when the line was verified against another Machine. A Run that
another of the Task's Runs here names in its latest `superseded` line lists those Runs in
`takesOverFrom`. Both are read from the Dispositions of every Run of the Task, not only the
page asked for, so a Run names its successor whichever page each is on. Only the latest line
counts: a later `merged` on the old Run replaces its `superseded` one, and the new Run then
no longer lists it.

## What became of the work

The board and a fresh Run detail share dated forge answers. A newer open answer revokes
an older merged disposition; a failed read preserves the last answer and dates it.
An old open answer is described as last read, rather than asserted current.
Qualified merge requests can still refresh after their checkout disappears.

```sh
collie --json run disposition <run-id>
collie --json run disposition <run-id> --as merged --ref "cego/collie!43"
collie --json run disposition <run-id> --as superseded --ref <other-run-id> --note "restarted clean"
```

A run's status says how its execution ended, and it is never rewritten. When the work it
was for lands by some other route — a person finishes it by hand and merges — that is a
different fact, recorded beside the status rather than over it, with what backs it up.
When a historical Run has a final card but no terminal result or available definition,
its status is `ended`, with the final card's `at` timestamp and its outcome unavailable.
That evidence ends the execution without asserting success or recreating its definition.
This is not a [Delivery](../CONTEXT.md), which is one message to one agent; `run
deliveries` is that.

The board records the same thing: **Mark merged** and **Mark abandoned** in a finished
Task's record, with its merge request as the reference. See
[the Control Plane](using.md#the-control-plane).

`--ref` names the merge request the disposition is about, in any form Collie reads one: a
URL, an [MR id](../CONTEXT.md), `cego/collie!43` or `collie!43`. Where it is one of the
Task's merge requests, the disposition is recorded on the Run that owns it, under its MR id,
whichever of the Task's Runs you named. A merge request that is not one of the Task's is
refused, and the refusal lists the Task's. Anything else, a commit or a Run, is recorded as
given on the Run you named. A `superseded` whose ref names, as one of its words, the Run it
would be recorded on is refused with `invalid_input`, and nothing is recorded: a Run cannot
supersede itself. A free-text ref, or one naming another Run, is recorded as given. The
board and chat's `collie_do` `disposition` take the same path. A ref may name a Run as
`<machine>:<run>`: by this Machine's hostname, or that name's first label, it is that Run
here. A Run of another Task here takes the work over only where it carries the same merge
request, or, with neither having one, the same branch of the same project. A `superseded`
naming another Machine's Run is checked before it is recorded: that Machine must be paired,
answer as its paired installation, and have that Run carrying this Task's merge request, or,
where either has none, the same branch of the same repository. The line is then kept on the
Task's Run that owns that merge request, whichever of its Runs you named, with the successor's
installation, Run, Task and the work it carries, and settles that obligation alone. A
successor that is unpaired, unreachable, missing or carrying other work is refused with its
reason, and nothing is recorded. The Flock chat writes a word naming the Machine the disposition goes to as
the bare Run id, since core's name for a Machine need not be its hostname.

Without `--as` the command reads. With it, `--as` is `merged`, `abandoned`, or
`superseded`, and there is deliberately no value meaning the run succeeded after all.
`run show` then says both: `failed · merged cego/collie!43 by mk`. Nothing is inferred —
Collie does not decide that a merge request it did not open was this run's work, so a
person says so and the record says who and when.

A correction is a new record rather than an edit, so what was believed before is still
readable. The most recent one is what `run show` reports.

A recorded `merged` settles its merge request only until the merge watch reads it open
after the record: the forge's later answer outranks it and the merge request is owed
again, while the record itself stays.

This is integrated here and not yet on the board: the Home's rows and Live region do not
read it, so a Run whose work shipped still reads as a plain failure there.

## Acknowledging a finished Run

```sh
collie --json run seen <run-id>
```

A Finished Task whose leading Run succeeded by itself with a summary, and has no
disposition, is [Unseen](../CONTEXT.md) until someone opens or acknowledges it. `run seen`
acknowledges it: the Run's host records who and when once, in the Run's own record beside
its disposition, and every board in the Flock reads it from there. Asking again, under the
same request id or another, records nothing new and answers with the first record. The
board, Desktop and an agent's `collie_do` `seen` go through the same operation.

Reading a Run records nothing: `run show`, `collie_run` and the Flock chat's turn about it
leave it unseen. A Run that ended before its host first started recording seen counts as
seen; that host writes the moment into its state directory, as `seen-since`, once.

## What a finished Run offers next

```sh
collie --json run actions <run-id>
collie run action <run-id> <offer-id> --input k=v
```

What to do next is the Workflow's own declaration — a module's `actions` and `followUps`,
a definition's `offers:` — never something Collie knows about a particular workflow. An
offer is listed when the Run's facts meet what it needs: a finding left open, a branch, a
merge request, tickets it wrote, something it was pointed at. The first eligible one is
marked as the obvious thing to do, and one that cannot be made is listed with the reason
rather than hidden.

An offer says where its inputs come from — the Run's own directory, its plan, what it was
pointed at, its branch, its merge request — and Collie fills those in, so `--input` is for
what only you know. What you pass wins where both have an answer.

Everything is decided again when you invoke one. The declaration is re-read from the code
as it is now, its eligibility is asked about the facts as they are now, and the arguments
are decoded by the workflow it starts — so an offer edited away, one whose facts have
moved and arguments the child will not take each start nothing at all. Desktop's actions carry the same offer ids into the same operation, so both doors refuse in the same words.

Once somebody has recorded what became of the work, its follow-ups are no longer offered.
Actions are given that fact and decide for themselves: looking at what was merged is still
worth offering.

## Drift

```sh
collie --json run drift <run-id>
```

What this run has drifted from, and the evidence for each. Two kinds, and the difference
matters: a **rule** constraint is one Collie checks itself — which paths changed, which
branch, which exit code — with no model involved at all; a **semantic** one is judged, and
judged against a capped diff of the files it names rather than a summary of them.

A rule check never passes on an absence. A `command_exit` rule whose verification nobody
ran is a breach, not a pass; so is an `output_field` rule against a step that wrote
nothing, and an `mr_target` rule with no merge request. "Nobody looked" and "it was fine"
are different answers.

`run drift` reads what those checks recorded. An unresolved report there shows on the board
and as attention `drift_unresolved`, and a cross-run check that was owed and never made as
`cross_run_pending`.

## Outcomes

```sh
collie run start implement --input plan=<source> --input recovery= --input outcome=bug
```

What kind of result a run has to prove, and so what evidence closes it:

| `outcome`       | What closes it, beyond the run's checks passing on the final tree                                                                                                                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| _(empty)_       | nothing more. Unclassified work is not a feature by default.                                                                                                                                                                                                  |
| `feature`       | the tickets it built are named, every check a ticket's `**Checks:**` line promised has a passing verification, and the review says the agreed scope was met                                                                                                   |
| `bug`           | one `regression` command, the same executable and arguments, recorded with `--expect fail` on a tree before the fix and passing after it                                                                                                                      |
| `refactor`      | the review says behaviour was preserved                                                                                                                                                                                                                       |
| `investigation` | a conclusion, references inside the run, and whether there is a patch at all                                                                                                                                                                                  |
| `docs`          | the documented commands, run as written, each with a passing verification                                                                                                                                                                                     |
| `migration`     | `migrate-up` and `migrate-down` (or `rollback`) both passing                                                                                                                                                                                                  |
| `performance`   | a [`final` Measurement](#measure) of the current tree against the merge base its merge request targets, a `gain` on the primary metric with every guardrail held, and the review says behaviour was preserved and the measurement is valid, of that same tree |

`performance` is fixed by a workflow and never asked for: starting `implement` with
`outcome=performance` is refused naming the kinds it may be asked for. A guardrail counts as
held only where its verdict is not `inconclusive` either. A `performance` Run whose tree is
its latest base tree again, every change reverted or dropped, ends without a patch and with
its findings, not failed; that is read from the trees (the Git tree its `HEAD` names and its
fingerprint against the latest Measurement's base tree), never from an Output. Its card and
`collie run show` name its latest `final` Measurement with its verdicts, and so does the
evidence a merge request is written from.

A follow-up started with `recovery=` empty still carries on its source's work, so its
evidence includes the source's own verification records, unchanged, where they are that
work's. Its admission binds the source's last final card, and only when the follow-up is
the same workflow carrying every input its offer fills from what the source was started
with, unchanged: a follow-up given other work binds nothing. The collector then takes only
the records that bound card lists, and only while the card is unaltered, the follow-up's
checkout is on its branch and its head is in that checkout's history. A `--expect fail`
among them needs a later passing record of the same command on a changed tree.
Both snapshots must be stable, and both commits must be in that card's history.
The failure must precede the card's head. The pass may share the failure's commit or follow it.
Baseline passes before the failure do not establish a fix.
Failures on trees that also passed, or replays after that command's first verified fix, are excluded even after intervening commits.
A follow-up of a follow-up, and a recovery of either, keeps
what the cards before it proved, each card checked the same way against the follow-up's checkout.
An invalid consumed card stops inheritance through that Run, even when it has no local verification records.
Rewritten history or another branch collects
nothing, and no record is renamed, so one named anything but `regression` still does not
prove a `bug`.

A reference inside the run is under its own directory or its checkout, or, for a run given
another Run's own plan directory, under that Run's directory, where its handoffs are.

Only a reviewer can move one kind of gap: the review's own verdict, `scope_met` for a
feature, `behavior_preserved` for a refactor, `supported` for an investigation, `accurate`
for docs, `compatible` for a migration, and both `behavior_preserved` and
`measurement_valid` for performance. Performance's two count only from a review of the tree
in front of the gate, which the workflow records beside the review (`reviewedOn`). A check that has not passed, or a reference
outside the run, is not a reviewer's to change.

A text search proves none of the rows above: a pass of `grep`, `egrep`, `fgrep`, `rg`, `ag`,
`ack` or `git grep`, also as the first word of a `sh -c` or `bash -c` script, shows the text
is there, not that anything works. A promised check, `regression`, documented command or
migration step whose only pass on the tree is a text search is a gap that says so. A promised
check or `regression` that passed on an earlier tree and has not run on this one, as after a
fix moved the head, is a gap naming that tree and the command to run again, not a failure. The record
stays in the journal, an agent may still run one for its own use, and the run's own checks,
which are the project's configured commands, are left alone. A bug reproduced by one command
and fixed by another is a gap naming both, each with the path its executable resolved to, so
a fix knows which one to run again. For `bug`, the same command is the executable as it was
asked, such as `bun`, with the same arguments in the same directory: a fail through a version
manager's shim and a pass through the binary it points at are one command, and the
environment each was recorded with still says which runtime ran. A record kept before the
asked executable was compares by the path it resolved to. Whether a record ran one of the
run's checks is still decided by the resolved path.

The gate runs before the merge request, which is where the claim is made. Collie runs the
run's own checks itself at the tree as it stands, reading them again at every pass, then
says what is missing. In `implement` it runs once every Slice is accepted; the review
verdicts come from each Slice's own review, which hands a verdict it did not give back to
that Slice's builder. What is missing goes to the agent that built the last Slice, a round at
a time, until a round changes nothing against the one before it: the Run then parks with the
gaps named, and resuming it proves it again. A verdict only a review can give is never asked
of that agent: where the Slices' reviews lack it, as after `set-outcome` changed the kind, a
review of the whole change since the merge base, for the kind as it stands, gives it. The
verdict it does not give and the blocking findings it reports go to that agent with its
summary, and the whole change is reviewed again after that round, until it is proved or a
round changes nothing and the Run parks; no merge request opens on blocking findings. A
stacked Change's review reads from its merge base with its blocker's branch, fetched first,
or, where the default branch merged in since is not in that branch, from a base that merges
both. A Run with no merge base reads from its first Slice's base and says so in its log. The agent may dispute a finding, as a Slice's
builder may, and the user rules; a finding ruled for the builder, at a Slice or here, is not
raised again for the rest of the Run. In `tune-up`, a check
that failed and named its failing tests has each of them run once more alone (`rerun`); one
that passes is a Flake, which is neither a gap nor a pass and is named in the merge request,
unless the branch adds or changes that test: then it is never a Flake but a gap, which goes to
the fixes.
A failure outside any test, such as a file's `afterAll` (bun's `(unnamed)`), cannot be run
alone, so a check that has one names no tests.
A check that failed naming no tests runs once more whole (`recheck`). Gaps a check could
still close go to the implementer for up to four fixes. Checks still missing after those
fixes suspend the Run with the gaps named, except where a fix changed nothing and disputed
every finding it was handed: the gate then logs `outcome unproved` and goes on to the merge
request, which names each disputed gap with the fixer's reason.
Repair the checks and resume the Run: a check whose latest record on the tree failed runs
again, and so does one whose pass was collected in another environment or before this host
started. Every pass but a `rerun`, which always runs — gate, recheck, fix, finish and the proof — runs a check only where
nothing already answers for it: it relies on the latest record of exactly that check's
command on the same tree, where it is a pass collected in the same environment by this
host, whoever asked for it, and logs `<pass>: <check> relies on verification <id>`. So a
check that passed on a tree is not run again
on that tree, and nor is one whose every failed test there was a Flake or fails at the base too.
Nor is a check that failed on a tree run again on it after a gate fix that left the tree as
it was: the round is read from the records already there, and the proof's whole `recheck`
is only for a check whose failures named no tests and that has had none on that tree
(ADR-0034, amended 2026-10-19). A changed tree or set of checks also gets fresh proof while
completed build Activities are retained. A missing review verdict gets a fresh review, and no other gap does;
if the outcome is still unproved, the Run fails with the gaps named and a follow-up
can repair the work; implement offers one after success or failure on a branch. Apart from
that disputed gate fix, the merge request is reached only once the outcome is proved. Only the latest
record of a check's exact command on that tree counts, whoever asked for it, so a
pass a later fail contradicts is not one, and a record that only shares the check's name
is not the check. In `tune-up`, each test a failed check still fails on after its rerun
is run alone before any fix, where the branch leaves the default branch, in the run's own
checkout, once per base revision. The merge request names each test that fails there too,
and a check whose every such test does is not handed to a fix. A check whose failures name no
tests has no baseline and remains required on the Run's tree: its exit code at the base
cannot show whether the branch added different failures. If merge request handling is unavailable,
the Run suspends with the reason instead of completing without delivery. A run with no
check named is not passed — an empty set would make the gate say yes to anything — and
that is a gap the implementer closes: each gate fix is told to name the repository's checks
with `collie run intent verification`. Still none after the fixes, or every one withdrawn,
and the Run is held like a check that still fails; naming one with `collie run intent
verification <run-id> --name … -- <command>` and then `collie run resume <run-id>` proves
it again.

An investigation that concludes there is nothing to change skips the merge request with a
note and finishes. That is a real outcome, and nothing is invented to have something to
merge.

`plan` chooses the outcome with its spec and forwards it, so a chained build is not
asked again. A value that is not one of these is refused at the front door rather than
discovered at the gate. A wrong one is corrected with `collie run intent set-outcome`
while the Run is live: each gate pass and the merge request read the kind as it stands then, and the merge request names the kind the Run was finally held to.
A dispute never changes the kind by itself.

`plan` and `review` runs have a kind of their own that nobody chooses — `plan` proves it
wrote tickets (`issues_dir` in its Output), `review` that it wrote a summary a human can
read — and neither opens a merge request, so there is no gate to stop them. Their row is
read once when the run finishes, and what is missing is recorded on the run and shown on
the board and in `run show`.

For an `implement` Run's final delivery, the checkout's forge — its `origin`'s host, else
`upstream`'s — decides: GitHub's adapter writes `gh` commands and GitLab's `glab` ones,
and the prompt names no other CLI. Both front doors ask the same host service for
readiness, assignee, template, Linear tickets and this branch's open merge request.
The commands quote repository, branch and assignee values so the shell passes them literally.
Readiness requires the forge's CLI installed and logged in to its host, and on GitHub able
to read the repository. An existing merge request on the branch is updated rather than
given a second one. Before every step that pushes — each build, fix round and gate fix,
and delivery — the host reads the branch's open merge request. Where it merges itself once
green, the step starts no agent: the Run records `not pushed: auto-merge is on for <url>`
and parks as Needs you until auto-merge is off and the Run is resumed. Where the forge
cannot be read, the step starts no agent either: the Run records `not pushed: whether it
merges itself is unknown: <why>` and parks until it is resumed with the forge readable.
`review`'s fix round is held to the same rule. The commands contain no command substitution: GitLab's
description and note are read from the file by `glab api` (`-F description=@<file>`).
An unavailable forge parks the Run with the repair it needs.
A delivery agent that did not push, supplied no merge request URL or reported findings
fails the Run with the reason and a follow-up repair; it cannot report successful delivery.

## Metrics

```sh
collie --json run metrics <run-id>
```

What a Run actually did, from its own journal: time to the first collected verification,
how many passed, failed or were unstable and how many Collie ran itself, how many slices
landed (each ticket once, by its name), how much rework (review rounds past the first, and
halts), and the largest context sample any of its agents reported. Plus the outcome it is
being held to, what the evidence gate found missing, and the obstacle where there is one.
`path` is `slices` for a Run built on the Slice path, and `classic` for an implement Run
started before it was the only one, or any other Run.

`usage` is the Run's token ledger, read from each agent's own harness records — Claude's
transcript and its sub-agents' beside it, Codex's thread events, Pi's session, and what
Collie's plugin writes for OpenCode. It is read whenever the host reads a context sample,
again when an agent is ended, and once more as the Run settles; a request read twice is
counted once, at its largest figures.

| Field          | What it says                                                                                                                                                                                                                                                                 |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `totals`       | `requests`, and the tokens in each category: `input` (uncached), `cacheRead`, `cacheCreation`, `output`, and `reasoning`, which is part of `output`, not added to it.                                                                                                        |
| `recovery`     | The same, for recovery: a Heal's sessions, one whose first prompt was an Output repair, and each request an agent made in a step after Collie sent it an Output repair or reminder.                                                                                          |
| `steps[]`      | The same per `step`: the work the agent was given last before each request.                                                                                                                                                                                                  |
| `heads[]`      | The same per `head`: the newest commit of the agent's checkout made by the time of the request.                                                                                                                                                                              |
| `sessions[]`   | Per `agent` and harness `session`, with its `harness`, `model`, `effort` and `recovery`: the same categories, `initialContext` and `peakContext` (all a request was sent), `compactions`, `toolResultChars`, `reminders` and `repairs`, its `startup` and its `subagents[]`. |
| `rounds[]`     | Each review `round`, when it started (`at`), and the `context` of the Run's last request before it, whichever of its agents made it.                                                                                                                                         |
| `children[]`   | Each Run this one started, and those started under them, by `runId`: the same categories, from its own ledger. One whose records could not be read is `unreadable`.                                                                                                          |
| `withChildren` | `totals` with every child Run's added: what the Run cost, its child Runs included, as a `self-improve` Run's Improvements are; unavailable where a child Run is unreadable.                                                                                                  |

A category a harness does not report is `null`, never `0`: Codex may report no cache
creation, and a Claude transcript may name no reasoning. A total is `null` where any
request it adds up did not report that category, so a Run whose agents ran on different
harnesses shows `null` rather than one harness's part. Only a Run with no requests at all
has every total `null`; one that spent nothing on recovery shows `0` in `recovery` for each category its `totals` knows. `startup` is a session's start-up
context in characters, by part: `system`, `persona`, `project`, `tools` and `skills`. Each
is `null` where the harness's records do not show it; today Codex shows its system prompt,
its tool list and its project instructions, every harness has the persona Collie gave it,
and none shows its skills. An agent with no controls — `compact_at_tokens` 0 and nothing to
ask — has no records to read and no ledger.

Terminal activity is not on this list, on purpose. A changing pane says an agent is alive;
it does not say anything was produced. The pane clock is liveness; this is progress.

Nothing here is a limit. Counts, tokens, costs and timings are recorded and shown; none of
them refuses anything, and there is no quota to exceed.

### Comparing two sets of Runs

```sh
collie --json run metrics --compare <run>=<case> … --against <run>=<case> … \
  [--audit <run>=<review-run> …] [--plant <case>=<file>:<line> …]
```

Two sets of Runs side by side, matched by case, so a change is judged on what it cost and
how good its work was together. `collie_run` takes the same as `compare`, `against`,
`audit` and `plant` lists. It reads only what the Runs' hosts recorded, so it works on
finished Runs and after a host restart.

- **Cases and repeats.** Each `--compare` and `--against` names one Run, with its case
  after `=`. Runs of one set sharing a case are its repeats: each figure is given per Run,
  and as the case's `median` and `range` (`min` and `max`). Runs with no case are matched
  in the order given, as cases `#1`, `#2`, ….
- **Audits.** `--audit <run>=<review-run>` names the independent review of that Run's
  final tree, started after it ended: the shipped `review` workflow, with the same
  reviewer, model and effort for every Run. Its final review's blocking findings are the
  Run's escaped defects.
- **Planted regressions.** `--plant <case>=<file>:<line>` names a regression planted in
  that case. A Run caught it where one of its own reviewers raised a finding at that file
  and line.
- **The Run that started it.** A Run started by another, as `plan` starts `implement`,
  counts that Run's tokens as its own, so planning is in the cost on both sides.

Each Run is given with its `path`: `slices` where it was built on the Slice path, else
`classic`.

Each Run's `figures`:

| Figure                    | What it is                                                                                                                                                                                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `<phase>.<category>`      | Tokens per category (`output`, `cacheRead`, `cacheCreation`, `input`, `reasoning`) for each phase: `startup` (each session's first request), `work` (the rest), `recovery` (as `recovery` above) and their `total`; a phase with no requests is `0`, or `null` where the `total` is. |
| `sessions`, `compactions` | Agent sessions, and the compactions in them.                                                                                                                                                                                                                                         |
| `peakContext`             | The most any one request was sent.                                                                                                                                                                                                                                                   |
| `zeroTouch`               | 1 where the Run's merge request is open or merged, its CI passed at its head, and nobody intervened; else 0. `null` where the merge request's state was never read.                                                                                                                  |
| `merged`                  | 1 where the Run's merge request merged; 0 where it has none or it did not; `null` where its state was never read.                                                                                                                                                                    |
| `accepted`                | 1 where the Run's final review by its own reviewers carried nothing blocking and every required Check passed on its final tree; else 0. No merge request is needed, so a trial in a checkout with no forge is judged the same.                                                       |
| `checksPassed`            | 1 where every required Check passed on the Run's final tree, 0 where one did not, `null` where the Run never finished.                                                                                                                                                               |
| `defectsFound`            | Blocking findings the Run's own reviewers raised, each counted once however many rounds it stood. Findings the builder reported are not counted.                                                                                                                                     |
| `escapedDefects`          | Blocking findings of the final review of the Run's audit; `null` with no audit.                                                                                                                                                                                                      |
| `reopenedFindings`        | Findings a review marked fixed and a later one marked open again.                                                                                                                                                                                                                    |
| `plantedCaught`           | 1 or 0 where the case names a planted regression; `null` where it names none.                                                                                                                                                                                                        |
| `interventions`           | Answers, steers, follow-ups, deliveries, resumes and holds on the Run, from its audit trail, by anyone outside it: a human, chat, or another Run's agent such as a trial's operator. The Run's own agents and Collie's hosts are not.                                                |
| `wallMs`                  | From the Run's start to its finish; `null` where it has not finished.                                                                                                                                                                                                                |

Each set adds its Runs' figures up (`peakContext` is the largest), and gives each token
figure per accepted change and per merged merge request: the figure divided by the set's
accepted, or merged, Runs. A set with none says `"no accepted change"` or
`"no merged change"` and gives no such figure. The human output says
`zero-touch <a>/<b>`: the set's zero-touch Runs of all of them. A figure unavailable for any
Run is unavailable for its case and its set, never counted as `0`.

Each case's `direction` says whether the `--against` set is `"no worse"` or `"worse"` than
the `--compare` set, on the medians, for the measures whose better direction does not
depend on what changed: `zeroTouch`, `merged`, `accepted`, `checksPassed` and `plantedCaught` (more is better),
and `escapedDefects`, `reopenedFindings` and `interventions` (fewer is better). Where
either side is unavailable it says `"unavailable"`. `defectsFound` has no direction: fewer
may mean a better builder or a weaker reviewer, so a decision rule that reads it names its
direction itself. The comparison states no percentage and no verdict.

**Obstacles.** Where one command fails several times in a row the same way — same exit,
same last line — Collie says so: on the record, in `run show`, and in the next prompt, so
the agent can change approach rather than repeat itself. It is a sentence, not a stop. A
counter reaching a number is not evidence that work cannot be done, and what prevents a
false claim of success is the evidence gate reading collected results.

## Checks

```sh
collie --json run checks <run-id>
```

Every check Collie ran for the Run, oldest first, and the one it is running now
([ADR-0042](adr/0042-a-check-collie-runs-is-seen-while-it-runs.md)). Each says its pass —
`gate`, `rerun` of one failed test alone, `baseline`, `recheck`, `fix` with its round,
`finish`, or a plain `check` — so three runs of the same suite read as what each was for.

| Field     | What it says                                                                                                                                                                                                                                                                                                                                                         |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `running` | The check running now, or `null`: `name`, `pass`, `round`, the `revision` it runs at, `elapsedMs`, `usualMs` (the median of its last five runs in this repository, `null` for none), `others` (checks this host is running beside it), `base` (the default branch a `baseline` runs where the branch left), the `sentence` the card says, its `log` and `lastLines`. |
| `done[]`  | Each finished one: `name`, `pass`, `round`, `result`, `seconds`, the `revision` it ended on, when it ended (`at`) and its `log`.                                                                                                                                                                                                                                     |

Each check's output is written to a log in the Run's evidence directory as it arrives —
both streams, in the order they came — and kept after it ends, up to 8 MiB; past that the
log says it was cut. `running.log`, `running.lastLines` (its last 40, including a short
log's first lines) and each `done[].log`
say where it is.

```sh
collie run checks <run-id> --follow
```

`--follow` prints the running check's output as it is written and exits when the check
ends, with a line saying how it ended; with no check running it says so and exits. Under
`--json` the output goes to stderr and the envelope carries what the check ended as. The
board's **Open check output** opens a pane in the Task's workspace running exactly this.

## Report

```sh
collie --json run report [--since <iso-date>]
```

Where Runs end, across every Run the host knows, whatever workspace is selected. For each
workflow: how many Runs completed, failed, are suspended or pending, how many recorded a
merge request, how many a human stopped, how many decisions were answered or are still
open, and the rework and verifications summed from each Run's metrics. Then each Run that
failed, with its reason, each that completed, with its result, and each that was stopped.
`--since` keeps only Runs admitted at or after that date.

The JSON report's `runs` list includes each Run's `runId`, `workflow`, `parent`,
`project`, `created`, `status`, `closes`, its merge request (`mr`), whether that merge
request's disposition was recorded as merged (`merged`), and the `questions` it asked that a
human's message did not set aside, each with its `name` and its `answer`, null while open,
in admission order.

Then the measures a change to Collie is judged by, under `measures` in `--json`. Each one is
counted from what the Runs in the window recorded, and each names the Run ids it counts
(`runs`), so an issue can cite them. Chat reads the same report through `collie_report`.

| Field           | What it counts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rounds`        | Runs with a review rally (a review allowed more than one round): `runs[]` with the round each `reached` and its `cap`, the `median` round (`null` for none), and `atCap`, the Runs that reached their cap.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `dispositions`  | `merged`, `superseded` and `abandoned`, each a `count`, its `runs` and its `share` of the three (`null` where none was recorded).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `steering`      | `runs[]`: each Run's `steer`, `followup`, `deliver` and `correction` counts and `byOrigin`. `byOrigin`: who asked — `human` (the board, Desktop, a terminal), `chat`, `agent` (an agent or a non-interactive CLI) and `host` (Collie's own corrections).                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `verifications` | `total`, `runs[]` with each Run's `total` and how many an `agent` and `collie` collected, `byCollector`, `repeated` (same Run, check, start tree, result and collector as one before it) and `executableOnly` (named only by its executable, such as `bun`).                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `parks`         | `byCause`: each **Park cause**'s `count` of parks, its `runs`, `toNextStep` (the `median` and `max` milliseconds from a park to the Run's next Step, `null` while none has moved on) and `humanResumes` (resumes a person asked for, from the board, Desktop or a terminal, while the Run was parked for it). `byReason`: each park's `reason`, with the Run, pane, path and command it named taken out so like counts with like, and `collectExpiries`: an agent that had written nothing when its collect budget ran out.                                                                                                                                                    |
| `recoveries`    | `byCause`: each `cause` and `action` (`reminded`, `rechecked`, `resumed`, or `healed`), its `count` and `runs`, how many `recovered`, and `toRecover`, the median milliseconds to recovery (`null` where none has). Resumes add `falseRecoveries`: an automatic resume followed by another park for the same cause. Heals add `falseRecoveries` (said `resumed`, still parked), `escalations` (ended with a person needed) and `healMs`, how long they ran in all: their usage, never enforced. Reminders time from the first turn ending without Output to decoded Output; successful resumes time from the park to the next Step, Heals from their start to their judgement. |
| `peakContext[]` | Each Run's largest context sample at a work boundary, in `tokens`, and the `agent` it was on. A sample, not tokens consumed; `null` is not recorded, and is never estimated.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

Every field before `measures` is unchanged. A park is recorded as a `halt` line in the Run's
metrics each time it parks, or parks for a different reason or cause, with its `cause` and the
`build` of the host that parked it; a halt from before causes were recorded counts as `unknown`.
Each Output reminder records a `recovery` line when sent, with its `cause`, `action`,
`recoveryId`, `outcome` (`still-absent`) and the host's `build`. Once the Output decodes,
another line records `output-written` under the same `recoveryId`. The report counts each
reminder once, using its latest outcome, including an Output corrected by the existing repair.
Rechecks record their result, build, and backoff. An automatic resume records a claim and its
outcome under one `recoveryId`; the report counts a completed resume once. A false recovery
counts as a resume, but contributes no successful recovery time. `run show` and the card
retain the latest recovery actions after the park clears; the record lists the latest 20.
Plain `run show`, chat's Run details, and Desktop's card and Run record show the park cause,
kind, and recovery actions too. Desktop cards show the latest two actions; the record shows the latest 20.
A context sample is recorded as a
`context` line wherever Collie samples a reused agent's context at a work boundary. A Run
from before those were recorded counts none of either. The text caps each list at 20 lines and each list of Run ids
at 10.

Like metrics, the report is data: no number in it is a threshold, and it refuses nothing.

## Verify

```sh
collie verify -- bun test
collie --json verify --run <run-id> -- bun test
collie verify --name typecheck --cwd <path> -- bun run typecheck
collie verify --isolated --prepare 'bun install' -- bun test
```

From a Run's agent pane, `--run` can be left out: the Run is the one whose agent the pane
is, found from the `COLLIE_AGENT` identity its launch set and the host's registration. Anywhere else, without `--run`, it
fails `invalid_input`: `verify needs --run outside a Run's agent pane.` A `--run` given
explicitly always wins.

Runs the command, watches its exit, and records the result against the run's tree — its
content, the Git tree the working tree would commit as, untracked files included, taken
**before and after**, with the commit it was on beside it. Committing the same bytes keeps
the result; changing any byte makes it about an earlier tree.
That pair is the point: a pass on a tree that changed while the command ran says nothing
about either tree, so such a result is `unstable` and never `pass`. So is a tree too large
to fingerprint at all, because two unmeasured trees are not one tree.
A tree git cannot stage or write is unmeasured too. Collie tries once more before it says
so, and the snapshot keeps git's message as `unmeasured`, so the record says why.

An `unstable` result between two measured trees names what moved: the record's `moved`
lists each path that differs between the start and end trees, from the repository root,
as `added`, `modified`, `deleted` or `type-changed`, and classed `tracked` (in the index),
`untracked`, or `lockfile` (a dependency lockfile such as `bun.lock`, either way). The
answer and a check's gap name the first five and how many more, with the verification id
that lists them all, and the Run's verification metric counts them by class.
Where a run in the checkout itself is `unstable` and a moved path is source, `tracked` or
`untracked`, the answer adds how to verify while editing: `collie verify --isolated`.

`--isolated` runs the command in a detached checkout of the tree it starts on, so edits
made in the checkout meanwhile cannot move it. That start tree already holds the untracked
files git is not ignoring, so untracked source is in the isolated checkout, and ignored
files such as `node_modules` are not. `--prepare '<command>'` runs first in that checkout,
such as an install of what the tree ignores. Its words are split on spaces, with no shell,
and it implies `--isolated`. The checkout is made under the Run's state as a Measurement's
base tree is (`git worktree add --detach`, of a commit of exactly that tree), and reused
while it is clean. Requests answered by one run share a checkout; any other gets its own,
so the same command asked from another directory never shares one. An executable inside the repository,
such as `./check.sh`, runs from the checkout, and the record names it by its path in the
checkout asked. Cleanup removes it once the Run has ended.
The record names the checkout and the prepare's command, exit status and seconds as
`isolated`. A failing prepare records the check `fail` at `stage: "prepare"`, with the
prepare's exit status and output, and never runs the command; that is never a pass, even
under `--expect fail`. The record proves the start tree, as every record does: its
directory is the one asked, its `start` is that checkout's tree at the start, and the gate
relies on it on that tree like any other. The isolated checkout's own trees are still
compared, so a command or a prepare that writes a file git does not ignore into it is
`unstable`. A tree too large to fingerprint, unmeasured, outside git or with changed
submodules cannot run isolated, and the verify is refused saying why. A Check runs
isolated where its `verify.json` entry says `"isolated": true`, after its
`"prepare": { "executable": …, "argv": [ … ] }` where it names one. Nothing is isolated
unless asked.

While a Check Collie runs itself collects proof on a checkout, the host holds deliveries to
that Run's agents working there, for the human's steer and an agent's message alike: a steer
is queued, its receipt says it is held behind that Check until it ends, and the card says
how many are held. Collie's own step and repair, and the answers to an agent's question,
wait the same way. A CI wait holds nothing.
The hold ends with the Check, however it ends; a Check that crashes releases it.

Reading the tree writes nothing in the checkout. Collie's status of a checkout runs with
`GIT_OPTIONAL_LOCKS=0`, so it never holds `index.lock` and a commit made beside it is never
refused for one. The tree is staged in a copy of the index that keeps the index's own
time, so an edit that leaves a file's size as it was, in the second the file was staged,
still moves the tree.

What the command prints is shown as it runs — its stdout on stdout and its stderr on
stderr, or both on stderr under `--json`, where stdout is the one envelope — and the exit
status is the command's own, so a failure says why the first time.

Command displays preserve argument boundaries: `echo 'a b'` reads differently from
`echo a b`. Control characters appear as escapes, so displayed commands containing them
are for reading; the recorded argv retains the original values.

| Flag         | What it does                                                                                                                                                         |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--run`      | The run this is a verification of, and whose tree is snapshotted. Defaults to the Run whose agent this pane is.                                                      |
| `--cwd`      | Where to run it. Must be inside the run's checkout, including one it was given later — a review's fix moves it to the reviewed branch's; defaults to it.             |
| `--name`     | What to call it on a card. By default the script it runs (`bun run typecheck` is `typecheck`), else the tool and its subcommand (`bun test`), else the tool (`tsc`). |
| `--expect`   | What a pass looks like: `pass` (default), or `fail` for a reproduction.                                                                                              |
| `--again`    | Run it even where this tree already has a record of it, to look for a flake. Never runs one of the Run's checks.                                                     |
| `--isolated` | Run it in a detached checkout of the tree it starts on, so edits made meanwhile cannot move it. Its record still proves that tree.                                   |
| `--prepare`  | A command run first in that checkout, split on spaces with no shell, such as `bun install`. Implies `--isolated`.                                                    |

Every record carries the **environment** it ran in: a digest of the executable's real path
and content, the `node` and `bun` that `PATH` resolves to, again by path and content, and
`PATH`, `NODE_ENV` and `NODE_OPTIONS`. It also covers the dependencies installed in the
checkout: the entries of the `node_modules` of every directory holding a tracked
`package.json`, by name and file identity, leaving out caches such as `.cache` and `.vite`.
Installing, removing or replacing a package makes an earlier record stale, and the command
runs again. A gate relies on an earlier pass only where this
matches, so an upgraded toolchain is a fresh run. A record from before environments were
recorded has none, and is never relied on. A record run isolated names, instead of what is
installed in the checkout, that it ran isolated and the prepare it ran after, since that
prepare is what installed its dependencies. So an isolated record answers an isolated check
with the same prepare, and never one run in the checkout itself.

A command that is exactly one of the Run's checks — the executable as resolved, its
arguments and its directory — is never run by `collie verify`: only the gate runs a Run's
checks ([ADR-draft-a-runs-checks-are-run-by-its-gate](adr/draft-a-runs-checks-are-run-by-its-gate.md)).
Where this tree has a record of it — the latest one, collected by this host in the same
environment, whoever asked for it, passed or failed — `collie verify` answers with that
record: it says `not run again: verification <id> of "<check>" passed on this tree` (or
`failed`) and names the record's log, exits with the record's exit code, and its `--json`
envelope is `{ "verification": <that record>, "ran": false }`. Where the tree has none, it
refuses with `invalid_state`, naming the gate: Collie runs that check itself, on the final
tree. The refusal says why no record answers, and the Run's log gets
`check: <name> not answered: <reason>`. `--expect fail` makes no exception, and a human's
`collie verify --run` is answered as an agent's is.

A command that is not one of the Run's checks is answered the same way where this tree
already has a record of it: the latest record of the same executable as resolved, arguments,
directory, `--name` and `--expect`, collected by this host in the same environment, that
passed or failed. It says `not run again: verification <id> of "<name>" passed on this tree`
(or `failed`), names the record's log and adds `--again runs it anyway`; the Run's log gets
`verify: <name> answered by verification <id>`. An `unstable` latest record, or a gate's
rerun of one failed test, answers nothing, and the command runs. A command that runs
because no record answers first prints `running it: <reason>`, and the Run's log gets
`verify: <name> runs: <reason>`. `--again` runs it whatever
is recorded; a Check is unaffected and is still answered or refused, `--again` or not.
A command that runs has `"ran": true` in its envelope; no script name is special.

The reason is exactly one of these, checked in this order:

- `no record of this command on this Run`;
- `the command differs from verification <id>'s`: the latest record under that name ran
  another command, as after its approved command was replaced;
- `the tree differs from verification <id>'s`: the latest record of the command is on
  another tree;
- `verification <id> on this tree is unstable or expected red`;
- `the environment differs from verification <id>'s`;
- `verification <id> was collected before this host started`. A pass counts only if this
  host collected it, because a restart is when a human may have repaired something outside
  the tree, so a check the host did not collect runs again, and this line says why.

The gate says the same in the Run's log, `<pass>: <check> runs: <reason>`, before it runs a
check it could not rely on.

Identical requests made while one is running share it: the same Run, executable as
resolved, arguments, directory, tree fingerprint, environment and `--expect`. The later
request prints `"<name>" is already running on this tree: waiting on it`, starts no
process, and gets the same record, whose `answered` lists each request it answered. A
request that differs in any of these runs its own process. Where the tree cannot be
measured or the environment read, nothing is shared. Where the run waited on is ended, as by
a stop of the Run that asked first, the waiting request runs the command itself.

The first line `collie verify` prints comes before the host reads anything of the Run:
`"<name>": usually <n> s; <k> other Checks running on <Machine>`, the usual being how long
the last Check of that name took on this host, or `no usual time yet` where none has finished
since the host started. The count comes from the host's running Checks. Requests waiting
for a slot or sharing an in-flight Check add nothing to it.

While the Machine is [Short of memory](using.md#short-of-memory), the host holds the
command before it runs, reading again every 15 seconds: `collie verify` first prints
`waiting for memory on <Machine>: <a> of <t> GB available`, then runs it once the Machine
is no longer short. Its result is the command's, unchanged. There is no flag to run anyway,
and a human's `collie verify` waits as an agent's does. A stop of the Run ends the wait
with `invalid_state`, and the command never runs. While a verify an agent asked for waits,
that agent's Output budget does not run.

Before the command starts, a check of the same Run that an earlier host left running is
ended: `collie verify` first prints `check <name> (pass <pass>) of <run> (pid <pid>), left
running by host <pid> (started <time>): ending it before this check starts`. One that is
still running after its SIGTERM and SIGKILL refuses the verify with `invalid_state`, naming
the check and its pid; `collie cleanup --apply` tries to end it again and reports what is
left. Once the command is spawned, it prints `"<name>" started, pid <pid>`: a wait after
that line is the command's own. Each of these lines is also written to the Run's log.

A check whose exit status, output or record cannot be written, as on a full disk, gives no
verdict: `collie verify` is refused with `invalid_state`, naming the check and what could
not be written, and nothing is recorded for it.

`--expect fail` is how a bug is proved to exist. A regression test that exits non-zero on
the tree before the fix is the evidence, so that record is a `pass`; the same command
succeeding is the reproduction failing, not the bug being fixed. Stability comes first
either way — a tree that moved under the command is `unstable` whatever was expected.

```sh
collie verify --name regression --expect fail -- bun test test/bug.test.ts
```

An agent's `collie verify` left running in the background is reported back to it: where
core says the agent has settled and Collie is still collecting its Output when the
command ends, the host sends it a `boundary` delivery naming the check, its result and exit
status, the commit and the log, which it keeps in the state directory's `evidence/<run>/verify/`.
So an agent may end its turn waiting on a verify, and on nothing else in the background
([steering](steering.md#what-the-host-sends-on-its-own)).

### What an agent gets back

Run from a Run's agent pane — the pane `--run` defaults from — `collie verify` does not
stream the command's output. It answers when the command ends with:

- the result and exit status, and for an `unstable` result why: the tree it ran on moved,
  from which fingerprint to which, or could not be measured, and where source moved, how to
  verify while editing with `--isolated`;
- `failed`, each failed test bun's output names as `<file> > <name>`, the first 50, and
  `more`, how many others;
- the record's `tail`, the last 4 KB of each stream;
- `log`, the reference to the whole log (`evidence:verify/<file>.log`, else
  `verification:<id>` where no log was kept);
- `bounded`, a line saying the output was bounded and giving the `collie run read` that
  reads the rest by range or `--search`.

A failure is never left out: the result line, a non-zero exit and the failed tests always
appear. Anywhere else, such as a human's terminal, the output streams as it runs.

### What Collie may run itself

An agent may `collie verify` anything but this run's own
[checks](../CONTEXT.md), which only the gate runs; Collie runs only those, matched argument for argument, and nobody approves them
([ADR-0055](adr/0055-a-run-never-asks-to-run-its-checks.md)). They are settled when the run starts — the `--verify`
entries given with it, else the project's `.collie/verify.json` at the run's base, else the checks remembered
for the checkout's remote (`~/.collie/user/verify/<host>/<path>.json`, by `origin`, then
`upstream`), else `~/.collie/user/verify.json`, whichever is found first and taken whole — and copied into the run's Intent as its `run_verification` list. Editing the file afterwards changes the next run and never a
running one. Where none of those has any, the run starts anyway and its agent names them
before it builds. From then on the Intent is the set: `run intent verification` adds to it
or removes from it, whoever calls it, and an Intent whose list has been emptied is a run
with no checks — the seed is not put back behind whoever removed them. A check whose
directory is outside the run's tree — `worktree` is its worktree, anything else is resolved
against its cwd — is refused when it is named, naming that directory and the run. A Run of
a workflow module keeps its set with the host rather than in an Intent, and the same command
amends it there.

```json
[{ "name": "tests", "executable": "bun", "argv": ["test"], "cwd": "worktree" }]
```

An entry may leave its check **to CI** with `"ci": "<job name>"`, the merge request pipeline
job that proves it
([ADR-draft-a-check-left-to-ci-is-proved-by-its-pipeline-job](adr/draft-a-check-left-to-ci-is-proved-by-its-pipeline-job.md)).
Its executable and arguments stay, to tell a human what the job runs. Nobody runs it locally:
the gate skips it, its missing local pass is no gap, and prompts list it as
`<name>: left to CI (job <job>), do not run it`. Once the merge request is open, the run
waits for that job on the merge request's head commit, read through the forge, and records
its pass as a verification of the check, with the job's URL. A failed job is first read
where the branch leaves its target branch: failed there too, with the same failed jobs and
tests in its pipeline, it is reported as failing before the run's changes, and left unproved. Otherwise it is retried once, and a pass on
the retry is reported as a Flake, unless the failed attempt's logs name a failed test of
the branch's own: one whose file the branch adds or changes, or whose name holds a string
a line the branch adds holds. That job is failed, as is one the forge says was retried
before, by anyone. A job that fails its retry goes to the builder in a CI
fix round, at most 4; see [`docs/workflows.md`](workflows.md). A job missing right after
its retry, as GitHub holds back a job behind `needs` until its needs finish, is waited on
like a pending one, up to 2 hours. A skipped, cancelled or missing job, a job not finished
after 2 hours, a checkout with no forge, or a job still failing after the last round parks
the run unproved, naming the check, the job and the commit.

```json
[
  {
    "name": "nuxi",
    "executable": "bunx",
    "argv": ["nuxi", "typecheck"],
    "cwd": "worktree",
    "ci": "nuxi-typecheck"
  }
]
```

An entry may run **before review** with `"before_review": true`. Before each review round
opens — in `implement`'s rallies, and after each fix the review workflow's "Fix findings" runs —
Collie runs every such check on the builder's tree, as `host.verify` runs any check, recorded in
the Run's verifications like any other. A failure goes back to the builder as a fix naming the
check and the `collie run read <run> verification:<id>` that shows its output, and no reviewer
starts on that tree; the check runs again on the fixed tree, and the round opens once every
marked check passes. Still failing after 4 such fixes, the rally stops with
`before_review_failed`, naming the check. The gate does not run a marked check again on a tree
that has not moved since it passed: it takes that pass, through the same lookup that answers
any check on an unmoved tree. A check left to CI cannot be marked, and an entry with both `ci`
and `before_review` is refused with that reason, from a file, `--verify` or
`set_verification` alike. Whether a Run runs marked checks before review is fixed when it
starts; a Run started on an earlier release runs none.

The base is the ref a checkout for the run is cut from: the remote branch it works on, else
the remote's default branch, else the local one. It is read the same way for a run that has
no checkout of its own, such as `plan`, and the run it starts inherits what it read. Only a
repository with none of those refs reads its working tree. So an uncommitted edit to the
file, or a checkout behind its remote, does not reach a new run: push the edit to the branch
the run starts from, or name the checks with `--verify` or `collie run intent verification`
([ADR-draft-a-runs-checks-are-read-where-its-checkout-starts](adr/draft-a-runs-checks-are-read-where-its-checkout-starts.md)).

Collie's own `.collie/verify.json` has two checks. `static` (`bun run check:static`) is run by
the gate on the final tree, so a head with an unformatted file or stale Rust types never
reaches a merge request. `check` (`bun run check`) is left to CI's `test` job, which passes
only when the jobs running that script's two halves did: its implement Runs and Releases
wait for the job rather than run the suite again.

A file that is there and does not decode is an error naming it and the ref it was read at, never an empty set, and
the start is refused as `invalid_input`, so a typo is never quietly replaced by an agent's
choice. So is `--verify` given to a plan that spans repositories: each repository is held to
its own `.collie/verify.json` at its own base, or remembered checks. No start is refused for having no
checks.

```sh
collie run start implement --input plan=… --input recovery= \
  --verify '{"name":"tests","executable":"bun","argv":["test"],"cwd":"worktree"}'
```

Everything after `--` is the executable and its arguments, spawned directly. There is no
shell: what was written down is what ran. The command's own exit status is passed
through, so anything wrapping `collie verify -- bun test` behaves as it would around
`bun test`.

Results are recorded as the Run's verifications, in `host.db`. An agent's Output saying the tests
passed is a **claim** and is shown as one; only a collected result is a verification.

A repository's checks are remembered from a Run that already has them:

```sh
collie run intent remember <run-id> [--replace] [--request-id <id>]
```

It writes the Run's current set, whole, to the file for its checkout's remote, and every
Run started in that repository later begins with it. It refuses a file that is already
there unless `--replace` is given. Chat does the same with `remember_verification`
([ADR-0035](adr/0035-a-repositorys-checks-are-remembered-by-its-remote.md)). Edit the file
to change the set, or delete it to withdraw it.

## Measure

```sh
collie measure --base <commit> --plan <file> --pass calibration
collie --json measure --run <run-id> --base <commit> --plan <file> --pass "cycle 2" [--cwd <path>] [--reason <why>]
```

A **Measurement** proves a speed-up, which a Check cannot: it compares two trees of this
Machine on many samples
([ADR-draft-a-performance-gain-is-proved-by-the-hosts-measurement](adr/draft-a-performance-gain-is-proved-by-the-hosts-measurement.md)).
The host makes the **base tree** as a detached worktree at `--base` with the plan's harness
commits it lacks applied, judged by content: those after the longest run of them whose files `--base` holds exactly as they left them, whatever their SHAs, under `measurements/trees/<run>/` in its state directory, and keeps it for
the Run's later Measurements of the same base. It also keeps every such tree, whatever its
Run's state, while a Measurement is running on this Machine, so `--run` may name a Run that
has ended; once none is running, an ended Run's trees are removed. The **candidate** is the
Run's checkout, or `--cwd` inside it. A candidate that holds every harness path is sampled
where it is. One
that holds none, such as a branch cleaned up for release, is sampled in a scratch worktree
the host makes at its head with the harness commits applied, kept and removed as a base tree
is. The checkout is left as it was, and the record names the commits applied as
`candidate.harness_applied`. A candidate holding only some harness paths is refused with
`invalid_input`, naming the missing ones. So is one with none of them and uncommitted work,
which a scratch tree cannot carry. `--run` defaults as for `collie verify`. A workflow asks for the same
Measurement with [`host.measure`](sdk.md#proving-it-rather-than-saying-so); both go through
one host operation, on the Run's own Machine.

| Flag       | What it does                                                                                                        |
| ---------- | ------------------------------------------------------------------------------------------------------------------- |
| `--run`    | The Run measured. Defaults to the Run whose agent this pane is.                                                     |
| `--cwd`    | The candidate tree, inside that Run's checkout; defaults to it.                                                     |
| `--base`   | The commit the base tree is made at.                                                                                |
| `--plan`   | A file holding the Run's benchmark plan as JSON.                                                                    |
| `--pass`   | Which Measurement this is: `calibration`, `cycle N` or `final`. Anything else is `invalid_input`.                   |
| `--reason` | Why the plan changed. A Run already measured under another plan refuses a new one without it, with `invalid_input`. |

The plan is frozen: a changed plan is a new comparison, measured only with `--reason`, which
its record keeps as `plan_reason`. A key left out takes its default.

```json
{
  "harness": { "commits": ["<sha>"], "paths": ["bench"] },
  "prepare": { "executable": "bun", "argv": ["install"] },
  "commands": [{ "name": "api", "executable": "bun", "argv": ["bench/api.ts"] }],
  "metrics": [
    { "name": "api.p95", "direction": "lower", "role": "primary" },
    { "name": "api.peak_kb", "direction": "lower", "role": "guardrail" },
    {
      "name": "api.errors",
      "direction": "lower",
      "role": "guardrail",
      "exact": true,
      "why": "a correctness count: every sample of a tree must agree"
    }
  ],
  "warmup": 1,
  "samples": 10,
  "limit": 600,
  "threshold": 5,
  "tolerance": 2
}
```

- **`harness`**: each commit is applied to the base tree, and must touch only `paths` (a
  path or a directory under one). One that touches anything else refuses the Measurement
  with `invalid_input`, naming each such path. So does one that does not apply.
- **`prepare`**: run once in each tree, base first, before any sample. Default none.
- **`commands`**: each sample runs every one, in order, in the tree's root, with no shell
  between.
- **`metrics`**: exactly one `primary`, the rest `guardrail`. For each command, the host
  reads `<command>.wall_ms`, `<command>.cpu_ms` and `<command>.peak_kb`. Where the command's
  last stdout line is one JSON object, each other number in it is `<command>.<key>` too: a
  command cannot report the host's three readings. Of stdout, the last 64 KiB are kept, so a
  longer last line reports nothing.
  `peak_kb` is the kernel's peak resident size for the process, which on Linux has the
  host's own size at the fork as its floor.
- **`warmup`** samples per side are recorded and never judged, and **`samples`** per side
  (at least 2) are.
- **`limit`**: seconds one sample, all its commands together, or one tree's prepare may take,
  the host's time to record and start each command included. A command still running at
  the limit is ended then, even while the host is still recording it.
- **`threshold`** and **`tolerance`**: percents, as in [Outcomes](#outcomes).
- A metric's own limits, each optional, and with a `why` whenever it declares one (a plan
  without it is `invalid_input`, naming the metric). They are written before anything is
  measured by the plan, and a later change is a new plan with its `--reason`:
  - **`threshold`** or **`tolerance`**: the plan's percent, for this metric alone.
  - **`absolute`**: a difference in the metric's own units too small to count, for a metric
    near zero or read in coarse steps. A difference within it is never a `gain` or a
    `regression`, and a metric whose interval's worse bound is within it is `held`.
  - **`exact`**: a deterministic count, such as a correctness check's mismatches. It is
    judged by its value, not by an interval. A tree whose samples of it differ is
    `inconclusive` and not `held`: the harness is not deterministic.

The host then samples alternately, A B B A …, base first, after the warmup. With each sample
it keeps the Machine's 1, 5 and 15 minute load and its memory reading. It judges each metric
by the ratio of the candidate's median to the base's, with a 95% bootstrap interval seeded
from the Measurement's id: `gain`, `no-change`, `regression` or `inconclusive`. Each metric
is also `held`, where the interval's worse bound is within its `tolerance` or its `absolute`.
A metric is `inconclusive` where its interval is wider than twice its `threshold`, and,
where it has an `absolute`, the interval of its difference is wider than twice that too.

**A comparison is measured once.** A request whose base commit, candidate tree (its commit
and fingerprint, as `collie verify` reads them) and plan match a recorded Measurement of the
Run returns that record, runs nothing, and answers `"ran": false`. That holds whatever the
pass and whatever the record says, an `inconclusive` one included, so a result cannot be
re-rolled. A changed tree or a new plan is measured again, and every Measurement stays on
the record.

**One Measurement runs on a Machine at a time.** Another one waits until the Machine is
free. While it waits, its Run's card and `collie run show` say `Waiting for this Machine:
Measurement <id> of <run> is running on it.`, and `collie measure` prints that line to
stderr. While the Machine is [Short of memory](using.md#short-of-memory), the Measurement
waits as `collie verify` does, and records that it waited. A stop of the Run ends either
wait, or a Measurement already sampling, with `invalid_state`, and records nothing.

Each command runs as one of the Run's checks does, recorded under the host's state directory,
so a host that dies mid-sample leaves no benchmark running: the next host, and the next
Measurement before it samples, ends what one left. A host that stops mid-sample ends its
benchmark and records nothing of it, so the next host measures that comparison afresh. A base tree is used again only while it
holds exactly the harness commits over `--base` and no tracked file changed; otherwise it is
made again.

A Measurement ends without a verdict when:

- a sample, or prepare, outlives `limit` (`TimedOut`);
- a command, or prepare, exits non-zero (`Failed`, naming the tree and keeping its output);
- a non-warmup sample has no reading of a declared metric (`Unjudged`, naming it);
- either tree's commit or fingerprint changed after prepare or after any sample, even where a
  later sample put it back (`Unjudged`, naming the tree).

Each record is kept with the Run's records in `host.db`. Under
`--json`, the envelope's `data` is `{ "measurement": <the record>, "ran": <bool> }`:

```json
{
  "measurement": {
    "id": "<run>-measurement-1793189238226",
    "run": "<run>",
    "pass": "calibration",
    "machine": "vm-mk",
    "plan": { "…": "the plan, with its defaults filled in" },
    "plan_digest": "949af28531ce47f8",
    "plan_reason": null,
    "base": {
      "commit": "<sha>",
      "cwd": "…",
      "head_sha": "<sha>",
      "fingerprint": "…",
      "lockfiles": { "bun.lock": "…" }
    },
    "candidate": {
      "cwd": "…",
      "head_sha": "<sha>",
      "fingerprint": "…",
      "lockfiles": { "bun.lock": "…" }
    },
    "environment": { "api": "<digest, as collie verify records it>" },
    "waited": { "memory": false, "machine": [] },
    "prepare": [{ "tree": "base", "exit": 0, "seconds": 4.2, "output": "…" }],
    "samples": [
      {
        "tree": "base",
        "warmup": true,
        "readings": {
          "api.wall_ms": 812.4,
          "api.cpu_ms": 640.1,
          "api.peak_kb": 91232,
          "api.p95": 41
        },
        "load": [3.1, 2.8, 2.5],
        "memory": {
          "available": 41943040000,
          "total": 67108864000,
          "pressure": 0
        },
        "at": "2026-10-28T12:07:19.029Z"
      }
    ],
    "result": {
      "_tag": "Judged",
      "verdicts": [
        {
          "metric": "api.p95",
          "ratio": 0.81,
          "interval": [0.78, 0.84],
          "verdict": "gain",
          "held": true
        }
      ]
    },
    "started": "2026-10-28T12:07:18.002Z",
    "at": "2026-10-28T12:07:41.310Z"
  },
  "ran": true
}
```

`lockfiles` names each dependency lockfile at the tree's root by its digest. `waited.machine`
names each Measurement this one waited behind. An infinite ratio or bound, from a zero
median on the base side, is the string `"Infinity"`. A `result` that is not `Judged` is
`{ "_tag": "TimedOut", "tree", "stage", "command" }`, `{ "_tag": "Failed", "tree", "stage",
"command", "exit", "output" }` or `{ "_tag": "Unjudged", "reason" }`, with `stage` either
`prepare` or `sample`. Chat runs `collie measure` as you would type it.

## Hold and release

```sh
collie --json run hold <run-id> [--request-id <id>]
collie --json run hold <run-id> --before <step-id>
collie --json run release <run-id> --before <step-id>
collie --json run steer <run-id> --step <step-id> "check the race first"
collie --json run withdraw-note <run-id> <note-id>
collie --json run hold --task <task-id> [--request-id <id>]
collie --json run release <run-id> [--request-id <id>]
```

`hold` stops a run taking on **new** work; whatever is already running carries on. The run
reads it at its next boundary and parks there, so work in flight finishes rather than
being cut off, and `run show` lists the `hold` under `controls`. It lasts until `release`:
nothing lifts a hold at a time.

`--task` holds every unfinished run of that Task, as `task list` prints its id, instead of a
single run. Each run takes its own hold, so releasing one lifts that one and leaves the
rest held. `--reason "<why>"` is recorded with the hold, and the board's `heldBy` says it
beside who held it.

## Fork a workflow or a persona

```sh
collie --json workflow fork implement --layer user --name ours
collie --json persona fork reviewer --layer project --name strict-reviewer
```

| Flag           | What it does                                                                       |
| -------------- | ---------------------------------------------------------------------------------- |
| `--layer`      | `user` (where you save workflow modules) or `project` (this project's `.collie/`). |
| `--name`       | The id the fork takes; it wins over the one it forked from.                        |
| `--request-id` | Idempotency key.                                                                   |

A workflow is forked by importing it: the fork imports everything it does not name, so
there is nothing to merge and no step to pick. A persona is Markdown and is copied whole.

An existing file at the target path comes back as `target_exists` rather than being
overwritten. See [Authoring](authoring.md) for what the resulting file means.

## Envelopes

With `--json`, every command prints exactly one line: a success or a failure envelope. That
holds for a crash too — a defect is caught and reported as `operation_failed` rather than
leaving you an empty stream and an exit status. The exceptions are
[`run wait --follow`](#watch-a-run), which streams events and ends without an envelope when
the run finishes, and [`onboard`](#onboarding-a-machine), which prints a line per step
before its envelope. The examples on this page are indented for reading; Collie writes each on
one line.

Success:

```json
{"ok":true,"data":{ … }}
```

Failure:

```json
{
  "ok": false,
  "error": {
    "code": "run_not_found",
    "message": "Run \"nope\" was not found.",
    "details": { "run": "nope" }
  }
}
```

`details` is command-specific and always an object. Without `--json`, a success prints its
human line and a failure prints `error.message`.

### Exit statuses

| Status | Meaning                                                                                                                                 |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `0`    | Success.                                                                                                                                |
| `1`    | The operation failed. Something happened, or tried to.                                                                                  |
| `2`    | The command line was wrong: `invalid_input`, `needs_input` or `workspace_required`. Nothing happened, so there is no receipt to replay. |

### Error codes

| Code                  | When                                                                                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workspace_required`  | The command needs a workspace and none could be determined.                                                                                                                    |
| `workspace_not_found` | The `--workspace` value does not resolve to a directory or known checkout.                                                                                                     |
| `workflow_not_found`  | No layer defines that workflow.                                                                                                                                                |
| `persona_not_found`   | No layer defines that persona.                                                                                                                                                 |
| `run_not_found`       | No Machine has a Run by that id.                                                                                                                                               |
| `run_outside_task`    | The Run is in another Task than the one this command is scoped to; `details` name its `task` and the `workspace` that reaches it.                                              |
| `task_not_found`      | `--task` named a Task that does not exist.                                                                                                                                     |
| `target_exists`       | A fork would overwrite a file that is already there.                                                                                                                           |
| `needs_input`         | Inputs are missing; `details.inputs` says which, with their questions.                                                                                                         |
| `timeout`             | `run wait --timeout` gave up.                                                                                                                                                  |
| `machine_unreachable` | A paired Machine did not answer within its bound; `details` name the `machine` and what was `seen`, and `waits` is `ssh_connection` where its link waits on an SSH connection. |
| `invalid_state`       | The run, or the installation, is not in a state where that makes sense — `upgrade --to` on a development checkout.                                                             |
| `invalid_input`       | A flag or argument was wrong.                                                                                                                                                  |
| `stale_cursor`        | A `run list` token was given by a host that has started again since; `details.machines` name it. List again from the first page, or take a fresh `cursor`.                     |
| `pending`             | Nothing is settled yet: a Machine it needs could not be reached, or whether Linear acted is not known. No receipt is kept, so the same `--request-id` asked again carries on.  |
| `operation_failed`    | Anything else, including a caught defect.                                                                                                                                      |

## Retrying safely

Every mutation — `run start`, `run answer`, `run stop`, `run resume`, `workflow fork`,
`persona fork` — accepts `--request-id`. Collie writes a receipt under its state directory
keyed by that id, so retrying the same id returns the original result instead of repeating
the effect. Choose one per intended action — any unique string — and reuse it for every
retry of that action:

```sh
collie --json run start implement --input plan="$PWD/plan" --input recovery= --request-id start-plan-1 \
  || collie --json run start implement --input plan="$PWD/plan" --input recovery= --request-id start-plan-1
```

A receipt is reserved before the action starts. If execution is interrupted before its
result is saved, retrying reports `outcome: unknown` instead of running the action again.
Check the Run and its recorded effects before submitting a new request.

A receipt belongs to one request: the same operation, the same Run and the same arguments,
with the Run read from who asked rather than from what the arguments say. The arguments are
the ones the command decoded, so an object written in another key order is the same
request, and an upload's own flags are the ones it sends: `--upload` with no path to
upload, or `--snapshot` on an upload, changes nothing. A file the CLI sends from this
Machine — an `--attach`, an upload's `--path` — is the path it resolves to, so `note.md`
and its absolute path are one request; a path the host is given as typed, such as an
artefact's `--path` without `--upload`, is not. A directory is counted as the physical path
it resolves to: a symlink and its target are one request, and a link pointed at another
checkout is another. A Schedule counts the checkout its `--workspace` resolved. A start
counts the workspace as it was named as well as the checkout it resolved, so one whose
workspace now resolves elsewhere is refused. A fork counts the physical directory it reads —
the `.collie` of the directory the command runs in, which `COLLIE_CWD` sets — and a user
fork also counts the project its source is copied from. A project fork writes in that
directory; a user fork writes under this Machine's user config directory instead. Only
`persona fork --layer project` takes the directory from `--workspace`, and only where no cwd
was given: `workflow fork` and a user persona fork always read the directory they run in,
whatever `--workspace` names. A local path that has gone, or that is no longer a
directory, is refused before its receipt is looked up, for a Schedule's `--workspace` and
for the directory a fork runs in, so neither replays the answer it was given while the
directory was there. `project create` and `project repository` count a repository argument
as typed. A relative checkout path also counts the working directory as given, including
the spelling of `COLLIE_CWD`. A relative `COLLIE_CWD` is anchored to the directory that
launched the CLI. These requests replay their recorded results even if the checkout moves.
A `run publish` counts the branch its Run's checkout is on and that
branch's commit, and pushes that commit even if the checkout moves on meanwhile, so a push
after a new commit is another request and takes a new id. A publish whose commit cannot be
read pushes nothing, nor does one whose checkout has switched to another branch since. A
request that reuses an id for anything else is refused as `invalid_input`, with none of the
stored answer, and applies nothing; check that first request's effect before retrying under
a new id. A receipt written before Collie scoped receipts to their requests is replayed only
to the same operation for the Run its stored answer names; every other request under that id
is refused the same way.

A failure carries the request id back in `error.details.requestId`, including when the id
was generated for you — so a failed send always leaves you something to retry with rather
than forcing a fresh id, which would be a second run rather than a retry. A `needs_input`
or `invalid_input` rejection writes no receipt, so the same id is free to reuse once you
have fixed the command — unless the refusal was a receipt conflict, which leaves the
first request's receipt in place for its own retry.

Native chat returns `Request: <id>` with its result; pass that value as `request_id` to
retry. A partially applied sequence keeps its receipt even if its last action asks a
question, so retrying cannot repeat the earlier actions.

`run start` and `run answer` are the two worth being careful with: without a request id, a
retried `run start` is a second run.

## Settings

```sh
collie settings list
collie settings set <key> <value> [--request-id <id>]
```

`list` prints every one of Collie's settings as this Machine has it, with its default.
`set` sets one through the host, refused as Desktop's Settings refuses it; an empty value
unsets it. It is an edit made now, so a Desktop that shares settings with its Flock gives it
to every Machine: the latest edit of a key wins
([ADR-0043](adr/0043-a-shared-setting-is-its-latest-edit.md)). Remembered answers and
anything else in `config.json` are not settings and are refused. `agent_profile` takes its
JSON as one quoted argument and is refused as a whole where any part of it is
([What Collie's agents get](using.md#what-collies-agents-get)).

`manager.agent` (default `claude/opus`), `manager.effort` (default `high`) and
`manager.fallbacks` choose the agent every Project's Manager runs on, unless a Project
overrides them with `collie project manager --set`.

Auto-routing settings under **Agents** ([ADR-0068](adr/0068-work-routes-by-role-and-domain-across-a-model-pool.md)):

- `models`: comma-separated list of enabled `harness` or `harness/model` entries for role-and-domain auto-routing (for example, `claude/opus, codex, antigravity/gemini-4-neon, opencode/deepseek-v4.1-flash`). Empty keeps the single `harness`/`model` default.
- `role_models`: JSON object mapping `<role>` or `<role>:<domain>` to an ordered list of `harness` or `harness/model` entries that override auto-routing without forking workflows.
- `decision_api_key` (this Machine only) and `decision_model` (default `gemini-decision-2`): opt-in Gemini Decisions API credentials used only when no explicit or repository `domain` applies and a prompt summary is present. Empty falls back to `GEMINI_API_KEY` if set, or skips classification.

`collie settings set board.done_days 3` keeps Seen Finished Tasks in Done for three days.
The setting accepts whole days of at least 1 and defaults to 1. See
[Days in Done](using.md#the-control-plane) for how edits affect Tasks already in Done.

## Cleaning up

```sh
collie cleanup
collie cleanup --apply [--request-id <id>]
```

`cleanup` lists what the host's sweep would remove now: one line per item with its
kind, what it is, its size and why it goes, then one line per thing Collie made and keeps,
with the one condition that keeps it, then the total a sweep would free. The listing is
judged against the latest board the host has built, so it answers at once on a busy host
but can name an item that has gone since; a sweep builds its own board and judges every
item again, so the listing never causes a removal. A listing asked while a sweep runs
answers with the last listing or sweep's judgement instead of judging beside it. `--apply` sweeps
now, through the host, and prints what it removed and what it freed; asked while a sweep
runs, it joins that sweep and prints its report. There is no
confirmation: the host sweeps the same way on its own every ten minutes. What each kind
keeps, and why, is [ADR-0045](adr/0045-collie-removes-what-it-made-once-nothing-needs-it.md);
[Cleanup](using.md#cleanup) says what a sweep covers. An `idle-agent` item is a finished
Run's agent, named as `<agent> of <run>`; it frees no disk, so its size is 0.

Under `--json`, both answer with the same `data`:

```json
{
  "remove": [
    {
      "kind": "generation",
      "target": "/home/me/.cache/collie/entries/generations/…",
      "bytes": 81920,
      "reason": "unused for 8 days"
    }
  ],
  "keep": [
    {
      "kind": "worktree",
      "target": "/home/me/.herdr/worktrees/…",
      "reason": "uncommitted changes"
    }
  ],
  "bytes": 81920
}
```

`remove` is what a sweep would remove, or, with `--apply`, what it removed, each with the
bytes it freed; `bytes` is their total. A thing a sweep could not judge — core not
answering, say — is in `keep` with that reason, never removed.

The `check` kind is a check's processes that no host is collecting, such as a child that left
its group, or one a starting host could not end. Its target is the check's id, and its
reason names the Run, the check, its pid and how long it has run; it frees 0 bytes. It is
proved by the check's running-check record in `host.db`, or by the marker in its environment
naming this installation and the check, which is read only from `/proc`. A process proved by
neither, or marked for another state directory, is never listed. A sweep ends it with SIGTERM, then SIGKILL if that leaves
it running, because a check's result is thrown away
([ADR-draft-a-check-ends-with-the-host-that-runs-it](adr/draft-a-check-ends-with-the-host-that-runs-it.md)).
A check this host is collecting is kept, with "this host is collecting it".

The `agent-process` kind is a process an agent left running outside its pane. Its target is
`pid <pid> of <agent> of <run>`, and its reason is the process's executable name (never its arguments) and why it goes:
`its Run <state>`, `its Run was superseded` or `its agent was closed`; it frees 0 bytes. What is kept is listed once
per agent, as `<agent> of <run>`, with the reason and how many processes it covers. A
sweep ends it with SIGTERM, then SIGKILL ([internals](internals.md#agent-leftovers)).

The `measurement-tree` kind is a base tree [`collie measure`](#measure) made, whose target
is its directory. It is kept while its Run has not ended, and, whatever its Run's state,
while a Measurement is running on this Machine. Once neither holds, a sweep removes it with
git's record of the worktree.

The `build-cache` kind is a git-ignored directory holding a signed `CACHEDIR.TAG`, such as a
Cargo `target`, in a worktree Collie made; its target is that directory. It is kept while a
Run that has not ended works in that worktree, with "<run> still works in this checkout",
and judged again just before a sweep removes it
([ADR-draft-a-worktrees-build-cache-goes-once-no-live-run-works-in-it](adr/draft-a-worktrees-build-cache-goes-once-no-live-run-works-in-it.md)).

## Usage

```sh
collie usage
```

How much of each Claude and ChatGPT **Subscription** this Machine's logins have used, as
its host last read it ([ADR-0049](adr/0049-work-goes-to-an-agent-with-usage-left.md)). One
line per window — session, weekly, and a model's own weekly — with its percent and its
reset, then a line saying how old the reading is and where it came from, or why there is
none:

```text
claude  team · me@example.com (Cego)  Session 31% · resets 10:49 (in 2h 3m)
claude  team · me@example.com (Cego)  Weekly 88% · resets Fri 12:59 (in 1d 4h)
claude  read 3 minutes ago from claude-status-line
chatgpt Codex is not logged in on this Machine; run `codex login`
```

Each read, from any door, is recorded under who asked in the host's `usage/operations.jsonl`,
keeping the latest 200. A window whose reset has passed counts as unused, whatever was last read. Under `--json`,
`data` is `{ "readings": [...] }`, one per Subscription:

```json
{
  "subscription": "claude",
  "account": "<organization uuid>:<account uuid>",
  "accountLabel": "me@example.com (Cego)",
  "plan": "team",
  "windows": [
    {
      "kind": "session",
      "label": "Session",
      "model": null,
      "usedPercent": 31,
      "resetsAt": "2026-10-08T10:49:59Z",
      "reached": false
    }
  ],
  "at": "2026-10-08T08:46:00Z",
  "source": "claude-status-line",
  "problem": null
}
```

`kind` is `session`, `weekly`, `weekly-model` (with `model`) or `other`. `reached` is the
source saying the window is used up whatever its percent. `account` is the account's id,
never its email. `source` is `claude-usage`, `claude-status-line` or `codex-app-server`, and
`problem` says why there is no fresh reading — an expired login, Codex not installed, an
endpoint refusing — with the last good windows kept where there were any.
[Usage](using.md#usage) says where the numbers come from and how fresh they are.

## Models

```sh
collie models [--harness claude|codex|opencode|pi]
```

Which models and efforts each harness installed on this Machine offers, as its host last
read them from the harness itself: the **Harness catalogue**
([ADR-draft-settings-read-what-harnesses-report](adr/draft-settings-read-what-harnesses-report.md)).
`--machine <name>` reads a paired Machine's. `--harness` keeps one harness. One line per
model, with its efforts, its default effort, and whether the harness hides it:

```text
claude    opus (Opus 5.5) · efforts low, medium, high, xhigh, max
claude    claude-haiku-4-5-20251001 (Haiku 4.5)
codex     gpt-6.1-sol (GPT-6.1-Sol) · efforts low, medium, high, xhigh, max, ultra · default medium
codex     gpt-reserve (GPT-Reserve) · efforts low, medium, high, xhigh, max · default medium · hidden
pi        from Collie's table: pi --list-models did not answer within 20s
```

Each harness answers from its own source: Claude Code the list the Agent SDK's
`supportedModels()` reads, Codex its app server's `model/list`, Pi `pi --list-models`, and
OpenCode `opencode models`. A harness that is not installed is left out. One that is
installed but cannot be read, because it fails, answers in a shape Collie does not read, or
takes longer than 20 seconds, gets a `from Collie's table: <why>` line, and its models are
then Collie's own table. The host reads each harness at most once every 30 minutes. After a
failure it waits a minute before the next read, and the wait doubles with each failure
after that, up to the 30 minutes. A model in the `models.<harness>` setting that the harness
does not list is added after the harness's own.

Under `--json`, `data` is `{ "machine": null, "catalogues": [...] }`. `machine` is the
Machine that answered, null for this one. Each catalogue is one harness:

```json
{
  "harness": "codex",
  "at": "2026-10-29T09:00:00.000Z",
  "table": null,
  "entries": [
    {
      "model": "gpt-6.1-sol",
      "label": "GPT-6.1-Sol",
      "description": "Latest workhorse model for coding and everyday work.",
      "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"],
      "defaultEffort": "medium",
      "hidden": false,
      "from": "harness"
    }
  ]
}
```

`at` is when the harness was last read. `table` says why it could not be read, and is null
when it was. `efforts` is empty for a model that takes none: a Pi model that does not think,
and every OpenCode model. `defaultEffort` is the harness's own default, where it names one.
`from` is `harness`, `table`, or `added` for a model the `models.<harness>` setting adds.
Chat reads the same catalogue with `collie_models`.

## Routing

```sh
collie routing [--domain frontend|design|backend|devops|performance|general] [--json]
```

Prints the active `models` pool, global `fallbacks`, and the resolved primary Model and fallback chain for each role (and `implementer:<domain>`) on this Machine using its live **Harness catalogue** and **Usage reading** ([ADR-0068](adr/0068-work-routes-by-role-and-domain-across-a-model-pool.md)). Pass `--domain <domain>` to filter all roles to one work domain, or `--machine <name>` to inspect a paired Machine.

When the primary Subscription is Exhausted, the human output marks the currently active fallback entry (for example, `[active: claude/opus medium; session 100%]`). Under `--json`, `data` is `{ "machine", "models", "roleModels", "fallbacks", "routes" }`, where each route carries `role`, `domain`, `source` (`auto`, `role-override`, `explicit`, or `default`), `primary`, `selected`, `from`, `why`, `chain`, and `problem`.

## Connections

```sh
collie connections [--json]
collie --machine vm-mk connections --json
```

Read the services this Machine is logged in to: GitLab, GitHub, Linear, Helle and Slack.
`--machine <name>` asks that paired Machine's host. The same registry serves
`collie_connections` in chat and the optional Connection lines in `collie doctor`.
See [Connection](../CONTEXT.md) and
[ADR-draft-a-connection-is-declared-and-read](adr/draft-a-connection-is-declared-and-read.md).

Each service reports `ok`, `absent` (not set up), or `broken` (set up but not working).
An `ok` reading names the account. Other readings give a fix. A failed probe affects only
its own reading; a probe that takes longer than six seconds becomes `broken`.
An absent or broken Connection does not fail this command. Failure to reach its Machine does.

- **GitLab:** the host Collie works against: the `GITLAB_HOST` override, else the `gitlab_host`
  setting, else its default, never glab's own default host. Its login is checked with
  `glab api user`, which identifies the token's current user.
  Environment tokens take precedence over glab's stored token. No token is printed.
- **GitHub:** `gh auth status --active --hostname github.com`, naming gh's active account.
- **Linear:** MCP configurations in Claude Code, Codex and OpenCode, including project
  configurations. Disabled servers are ignored. The account is the configured server's
  name, not an authenticated user; this check does not verify the MCP's OAuth login.
  Claude uses `.claude.json` and `.mcp.json`, Codex uses `config.toml`, and OpenCode uses
  `opencode.json` or `opencode.jsonc`. Their config-directory environment overrides apply.
- **Helle:** the existing credentials and `/me` check, with the token owner's user id.
- **Slack:** the human's own sign-in, which Desktop gives each Machine as `slack-user.env`;
  Slack's `auth.test` has to name the same user and team, and not a bot. A Machine with only an
  older Collie's bot token reads `absent`, and its fix is to sign in to Slack.

Under `--json`, the envelope is:

```json
{
  "ok": true,
  "data": {
    "machine": null,
    "connections": [
      {
        "id": "gitlab",
        "reading": {
          "state": "ok",
          "account": "mk",
          "detail": "gitlab.example as mk"
        }
      },
      {
        "id": "github",
        "reading": {
          "state": "absent",
          "detail": "no GitHub login on this Machine",
          "fix": "gh auth login --hostname github.com --web"
        }
      }
    ]
  }
}
```

`machine` names the Machine that answered, or is null for this one.
Desktop's merged view retains each Machine's reading. A missing login gets
`reusable: { "from": "<machine>" }` when another Machine has a working login.
This is an offer of a source; reading Connections never copies credentials.

## Schedules

```sh
collie schedule add <name> <workflow> --cron <expr> [--tz <zone>] [--paused] \
  --input <k=v>… [--workspace <checkout>] [--verify <check>…] [--request-id <id>]
collie schedule list
collie schedule pause|resume|remove <name> [--request-id <id>]
collie schedule move <name> --to <machine> [--workspace <checkout there>] [--request-id <id>]
```

A **Schedule** is a start this Machine's host makes by itself whenever a cron expression
falls due ([ADR-0052](adr/0052-a-schedule-is-a-saved-start-its-host-fires.md)). `add`,
`pause`, `resume` and `remove` act on the Machine they run on, or on the paired Machine
`--machine` names, and name it: its hostname and its installation id. That Machine's host
records who asked as `cli` or `cli-tty`, with `from.machine` naming the Machine the command
ran on.

`add` saves a start as an agent's start gives one — the Workflow, every Input (an optional
one as `""`), the checkout, and `--verify` checks — with a name of lowercase letters, digits
and hyphens, at most 40 long, that no other Schedule on this Machine has. `--workspace`
names the checkout: an absolute path, a workspace's id or label, which is saved as that
workspace's checkout path, or `projects-root`; without it, the checkout the command runs
in. `--cron` is five fields — minute, hour, day of month, month, day of week — read in
`--tz`, an IANA time zone, this Machine's own by default. The start is checked as it would
be now: a missing checkout or Input is `needs_input`, naming it; an Input the Workflow will
not take, a cron expression or time zone that does not parse, and a name already used are
`invalid_input`; a Workflow nobody saved is `workflow_not_found`. `--paused` adds it paused,
so it fires only once it is resumed. With `--machine`, nothing here is read to decide it:
the start is sent as given, `--workspace` as an absolute path on that Machine or
`projects-root`, and that Machine's host checks it against the modules it has saved and the
checkouts it has, refusing it with its own reason (`invalid_input` or `needs_input`).

`pause` stops it firing; a Run it started that is still going goes on. `resume` fires it
again from its next occurrence after now, never catching up on what fell while it was
paused; pausing one that is paused, or resuming one that is not, is `invalid_state`. `remove` removes it, and every
Run it started stays. There is no edit: remove it and add it again.

The host starts each occurrence as a fresh start is placed, in a Task of its own unless it
is about a Task's work — a merge request one of its Runs opened or was given, or a branch
a Task's Runs were placed on — under the request id `schedule:<name>:<occurrence>`
and the Actor `schedule`, whose `schedule` field names the Schedule and the occurrence. It never
starts a second Run while the last one it started is going, asking, parked or stalled; the
occurrence that fell meanwhile starts as soon as that Run ends. Occurrences missed while no
host ran start once, late, for the latest of them. While core does not answer, the start
waits and tries again each minute; any other refusal is recorded against its occurrence,
and the next occurrence is tried as usual.

`list` lists this Machine's Schedules and every paired Machine's, each entry naming its
Machine; a paired Machine that does not answer is named in `machines` as away, with what was
seen, as `run list` names one. With `--machine` it lists only that Machine's.

`move` moves a Schedule from this Machine, or the one `--machine` names, to `--to`: a
paired Machine's name, or this Machine's own as `run list` shows it. It adds the same start
on the target, paused, in the checkout `--workspace` names there or the same path; removes
it from the source; then resumes it on the target, where it fires from its next occurrence
with no catch-up. The Runs it already started stay where they ran. Both Machines must answer
before anything changes, or it is `machine_unreachable` and neither changes. A name on
neither Machine is `invalid_input`. A target that refuses the start is `operation_failed`
with its reason and nothing moved; a move that stops after the first step is
`operation_failed`, leaves the copy paused and says so, and the same request id finishes it
without repeating a step. It answers with the target's `resume`, as `resume` does.

Under `--json`, `list`'s `data` is the Machine asked, every Schedule listed, and the
Machines that did not answer:

```json
{
  "machine": { "installation": "6f0c…", "hostname": "laptop" },
  "schedules": [
    {
      "machine": { "installation": "6f0c…", "hostname": "laptop" },
      "name": "self-improve-daily",
      "workflow": "self-improve",
      "checkout": "/home/me/collie",
      "cron": "0 7 * * *",
      "tz": "Europe/Copenhagen",
      "paused": false,
      "start": {
        "workflow": "self-improve",
        "inputs": { "improvements": "3" },
        "workspace": "/home/me/collie",
        "verify": []
      },
      "next": "2026-10-13T05:00:00.000Z",
      "last": {
        "occurrence": "2026-10-12T05:00:00.000Z",
        "outcome": {
          "kind": "run",
          "run": "run-1a2b3c4d",
          "status": "complete"
        }
      }
    }
  ],
  "machines": [{ "machine": "vm", "state": "away", "note": "vm did not answer: …" }]
}
```

`start` is the saved start, enough to add the same Schedule elsewhere. `next` is null while
it is paused, and while it waits for its last Run to end. `last.outcome` is one of `run`
(the Run and its status), `waiting-for-run` (the same, still going), `waiting-for-herdr` (the retained wire name for waiting for core),
or `refused` with the `reason`. `add`, `pause`, `resume` and `remove` answer with
`{ "machine", "change", "name", "schedule" }`, where `schedule` is the entry as `list` shows
it, and null once removed. Each change and each occurrence is recorded, with who asked, in
the state directory's `schedules/<name>/operations.jsonl`.

## Upgrading

```sh
collie upgrade
```

What it does depends on where the installation is, never on its git state
([ADR-draft-an-installation-is-the-release-its-runner-carries](adr/draft-an-installation-is-the-release-its-runner-carries.md)):

- **A release** — an installation that is not a checkout — goes to the newest release, read
  from `<releases>/latest` (`COLLIE_RELEASES`, else
  `https://github.com/cego/collie/releases`). Where that is the runner's own version, the
  runner places the release it carries into the
  [Collie directory](using.md#the-collie-directory)'s `release/`, replacing it whole, so it
  also repairs a damaged one. Each file there that differs from what the last placement
  recorded is first copied into `kept/<when>/`, and the report names each one with how to
  fork it into `user/`. Placements into one Collie directory take turns under its
  `placing.lock`, so a CLI, Desktop and a peer upgrading at once never mix two releases.
  Another version's runner is downloaded with its `.sig`, verified
  against Collie's Ed25519 release key, and handed the upgrade (`upgrade --to <version>`
  against the same Collie directory); what it reports is this upgrade's report. No git is
  involved, so nothing anyone wrote can block it. A newest release that cannot be read, a
  download that fails or a runner that does not verify is `operation_failed` with the
  reason, a version with no release is `invalid_input`, and in each case `release/` is left
  exactly as it was. A runner that was not built as a release places nothing and is refused
  as `invalid_state`.
- **A development checkout** — a clone prepared from anywhere but the Collie
  directory — is pulled with `git pull --ff-only --autostash`, so uncommitted work rides
  through a pull that touches other files. A pull it cannot do, a conflict included, is
  reported in git's words rather than installed over.
- **A clone at the Collie directory**, an install from before ADR-draft-an-installation-is-the-release-its-runner-carries, becomes a release.
  `release/` and `kept/` are added to the clone's `.git/info/exclude` first, so the release
  never shows as a change in it. The target release's runner (the newest, or `--to`) is
  downloaded, verified and handed the upgrade with `COLLIE_ROOT` at `release/`: it
  places the release there, points the shim and operator skill at it, and the host the clone served is replaced
  by the release's. The runner is downloaded even at this runner's own version, because a
  clone's runner may have been built from its source. Then the clone is removed — everything
  in the Collie directory but `release/`, `user/` and `kept/` — only where nothing in it is
  yours: no changed or untracked file, no ignored file beyond `bin/`, `node_modules/` and
  `user/`, no commit that no remote branch contains, no stash, no linked worktree, and no live
  Run working in it. Where any of those is found, or the host cannot be asked about live
  Runs, the clone is kept exactly as it was and the report names what kept it; it is an
  ordinary checkout from then on. Under `--json`, `data.clone` is `"removed"` or
  `{ "kept": ["<what kept it>", …] }`.

Then it runs `prepare.sh` —
the one routine every entry point ends in, so this brings the runner and
shim, the operator skill and the skills up to date together rather than replacing the
runner alone. In a checkout, a
runner `install.sh` downloads replaces the one there only once its signature checks out
([Build and release](internals.md)). Otherwise an install with bun builds the runner from
source, and one without keeps the runner already there and the `runner` step fails. In a
release, the runner is the one placed, and nothing is downloaded or built.

The report names what moved: the commit range where the checkout advanced, and one line
per preparation step saying whether it was done, was already in place, or was skipped —
so "nothing to do" reads differently from "the runner updated but the skills step could
not run". A skipped step is not a failure: `upgrade` still succeeds. Under `--json` the
same steps are in `data.steps`; a release adds `data.release`, the version placed, and
`data.kept`, each file copied aside, relative to the Collie directory.

The last step, `desktop`, brings [Collie Desktop](using.md#collie-desktop) on this computer
to the version `upgrade` moved to, where this user has a released Desktop installed that
is older. It downloads that release's Desktop update and stages it where Desktop's own
updater would (`$XDG_DATA_HOME/dk.cego.collie.desktop/stable/self-extraction/`, else under
`~/.local/share`), only once its tar verifies against the release key, as Desktop's own
updates are checked. A Desktop that is running is never replaced underneath it: the step
says the update "applies when you restart Desktop", and Desktop announces it as ready within
a minute. Otherwise it installs when Desktop next starts. An update already staged that is
newer, by Desktop's own download or an earlier `upgrade`, is never replaced by an older one,
and one it replaces has its tar removed. A download that does not verify is not
staged, and the step is `failed` with the reason. A Desktop already at the version is
`already in place`, so Desktop upgrading this computer to its own version changes nothing.
There is no `desktop` step where no released Desktop is installed, where Desktop runs from
a checkout, or anywhere but Linux x64. On macOS, Desktop updates itself from the release as
it does on any platform; `upgrade` stages nothing for it.

```sh
collie upgrade --to 0.27.0
```

Moves a release to exactly that version, older or newer, through the same download and
hand-off, and reports the same way, with `data.version`. `--to` the runner's own version
places it again, which repairs a damaged `release/`. A development checkout is refused as
`invalid_state` and left as it was: only `git` moves it, and Desktop and paired Machines
never upgrade it. A host's `identity` names a development checkout's build as
`development: "<version>+<sha>"`. A clone at the Collie directory becomes exactly that
release, as above.

## Onboarding a Machine

```sh
collie onboard [--to 0.27.0] [--secrets-stdin] [--skip helle] [--skip linear] [--gitlab-host <host>]
```

Takes a Machine from bare to a working Collie host, and repairs a half-onboarded one: every
step looks before it acts, so running it again does only what is missing. `--to` is the
release to install, this runner's own version when it is not given. Nothing runs sudo.

Its GitLab is one host: `--gitlab-host`, else `GITLAB_HOST`, else the
[`gitlab_host` setting](using.md#your-defaults), `gitlab.cego.dk` by default. The token
page, the glab login, the push and the closing doctor all name that host.

| Step           | What it does                                                                                                                                                                                                                                                                                                                                                                        |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `system`       | Checks for `git`, `curl` and `openssl`, or the one `COLLIE_OPENSSL` names (which checks a downloaded runner's signature; any version, LibreSSL included, will do). Any missing stops here with `needs_root` and the exact command                                                                                                                                                   |
| `collie`       | Places the release this runner carries into the [Collie directory](using.md#the-collie-directory) (`COLLIE_DIR`, else `~/.collie`) as [`upgrade --to`](#upgrading) does: `done` when it placed, migrating a clone found there, and `in_place` when `release/` is already at the version. Another version's runner is downloaded, verified and handed the upgrade. Nothing is cloned |
| `claude`       | Anthropic's user-level installer, `curl -fsSL https://claude.ai/install.sh \| bash`, if there is no `claude`                                                                                                                                                                                                                                                                        |
| `path`         | Adds `~/.local/bin` (and `COLLIE_BIN_DIR`) to PATH in the shell's profile (`~/.bashrc`, `~/.zshrc` or `~/.profile`)                                                                                                                                                                                                                                                                 |
| `prepare`      | `prepare.sh`: the runner and shim, the operator skill and the skills. A runner `install.sh` downloads is installed only once the release key's signature (`<asset>.p256.sig`) checks out                                                                                                                                                                                            |
| `claude-login` | `claude auth login` in this terminal, if `claude auth status --json` says Claude Code is not logged in; without a terminal, `needs_human` with that command                                                                                                                                                                                                                         |
| `gitlab`       | `glab auth login --hostname <host> --stdin` with `GITLAB_TOKEN`, if glab is not already logged in there, or is logged in with another token than the one given. Without a token: `needs_human`, with the token page and its `api` and `write_repository` scopes as `url`                                                                                                            |
| `push`         | Generates `~/.ssh/id_ed25519` if there is none and registers it with `glab ssh-key add`, unless the Machine can already push (over HTTPS with glab's login, or with its own key). GitLab's host key is trusted on first use, and a key GitLab already has counts as registered                                                                                                      |
| `helle`        | Writes `HELLE_API_TOKEN`, and `HELLE_API_URL=https://helle.cego.dk` for other Helle clients, to Helle's credentials file, owner-only; with no token given and no file, `needs_human`, saying how Slack's `/helle token` makes one                                                                                                                                                   |
| `linear`       | `claude mcp add --transport http --scope user linear-server https://mcp.linear.app/mcp`, then `claude mcp login linear-server` in a terminal of its own, whose URL is streamed: the one it prints, or the one with its callback port it hands `$BROWSER`, which a shim writes down                                                                                                  |
| `doctor`       | [`collie doctor`](#checking-an-installation); onboarded means it is ready                                                                                                                                                                                                                                                                                                           |

A runner from a [development checkout](using.md#running-a-checkout-of-collie) — one that is
not at the Collie directory — gets the checks only and the logins: nothing is installed and
its checkout is not moved.

Secrets are never arguments. `--secrets-stdin` reads `KEY=value` lines from stdin —
`GITLAB_TOKEN` and `HELLE_API_TOKEN` — and the token reaches glab on its
stdin too. Helle and Linear count toward onboarded unless `--skip` names them; a skipped
step reports `skipped`. Doctor's own checks for them stay optional. A `SLACK_BOT_TOKEN` given
there is not written: its `slack` step reports `skipped` and says to sign in to Slack from Desktop.

Each step prints a line when it starts and one when it ends. Under `--json` each is a JSON
line, then the envelope:

```json
{"event":"start","step":"system","title":"Checking for git, curl and openssl"}
{"event":"result","step":"system","status":"needs_root","detail":"git must be installed as root; run the command, then onboard again","command":"sudo apt-get install -y git"}
```

A step that needs the human in the middle of it streams a `human` line first, as the Linear
login does with its URL and the local port its redirect comes back to:

```json
{
  "event": "human",
  "step": "linear",
  "detail": "open this to let Claude Code reach Linear",
  "url": "https://mcp.linear.app/authorize?…",
  "port": 62074
}
```

In a terminal the login also takes a pasted redirect URL. Chat can propose an onboarding
too (the `onboard` action, with an optional `skip`); nobody is watching that stream, so its
logins are left as `needs_human` steps rather than started.

`status` is `done`, `in_place`, `skipped`, `needs_root`, `needs_human` or `failed`; a
result may carry the `command` to run by hand and the `url` to open. The envelope's
`data.ready` is true only when every step ended `done`, `in_place` or `skipped`, and
`data.steps` repeats every result; otherwise it is an `operation_failed` that lists what is
left, and the exit status is 1. Re-running is the retry.

## Checking an installation

```sh
collie doctor
collie doctor --json
collie doctor --gitlab-host gitlab.example.com
collie --machine vm-mk doctor
```

Every prerequisite in one pass, each with the command that fixes it: `hc` and its core
(below); the runner built and the `collie` shim on PATH (installed-but-not-on-PATH is
its own reported state); every skill and every harness
the loaded workflows and personas name; whether the checkout is behind its remote; the
Projects root and its source — `projects.root`, `GITTE_CWD`, or the home directory, the last
a `!` warning that never fails the run; Claude Code logged in, from
`claude auth status --json`, where `claude` is on PATH; and, for the one GitLab host Collie
works against, `glab` present and logged in there, the token's expiry — a `!` warning within
14 days of it and a failure once it has passed — and whether this Machine can push there,
over SSH with its own key, or over HTTPS where glab configured git to use it. An agent sshd
forwarded into the session does not count, since it goes when the computer it came from
sleeps. That host is `--gitlab-host`, else `GITLAB_HOST`, else the
[`gitlab_host` setting](using.md#your-defaults). Any other host glab knows is named in one
`other gitlabs` note, unchecked, and never fails the run. Where any checkout under the
Projects root is on GitHub — its `origin`, else `upstream`, is on github.com — a `gh` check
follows: `gh` on PATH, else a failure fixed by installing it from https://cli.github.com,
and `gh auth status --hostname github.com`, whose failure's fix is `gh auth login
--hostname github.com`. Its detail says how many checkouts use GitHub. A Machine with no
GitHub checkout has no `gh` prerequisite check; its optional GitHub Connection is still read.

**hc** is `herdr-core` on PATH, else where upstream's installer puts it
(`~/.local/bin/herdr-core`, or `HC_INSTALL_DIR`), at or above the version `hc-pin.json`
pins, which is a minimum: a newer patch, minor or major passes. Versions order by semver
precedence, so a prerelease is older than its release (`0.1.14-rc.1` is below `0.1.14`). One
missing, older, or naming no version fails, with upstream's installer for the pinned version
as the fix. **Core** fails where the default core session (`HC_SOCKET`, else the `socket`
core's `config.toml` names, else `HC_SESSION`'s socket) does not answer `hello` within 5 seconds, with `hc server start` as the fix.
**Herdr 1** names historical registered Incarnations without the core marker. They stay
readable but cannot receive messages or recover automatically. Resume their Runs
explicitly to start agents on core. This check opens no old socket and runs no `herdr`
executable.

**Disk** covers each filesystem holding the state directory, `~/.cache/collie`, Collie's
worktrees and the temporary directory, once each. One with less than 10 GiB free, the reserve a
Check pass, `collie verify` or a measurement keeps, is a `!` warning naming it, with what [`collie cleanup`](#cleaning-up) would free where a host has
served this state directory, and `collie cleanup --apply` as the fix. It never fails the run.
An agent's launch and a compaction keep only 5 GiB, and a start reads only the state
directory and its own checkout, so a warning on a cache or temporary directory alone holds
no start ([Short of disk](using.md#short-of-memory)).

**Memory** gives this Machine's reading, as `8.1 of 62.0 GB available (13%)`, with
`, pressure 0.0` on Linux. While the Machine is
[Short of memory](using.md#short-of-memory) it is a `!` warning naming the agents
[`collie cleanup`](#cleaning-up) would close, with `collie cleanup --apply` as the fix, or
saying there are none, with no fix. Memory that cannot be read is a `!` warning saying where
it was read from. It never fails the run.

**Checks**, where a host has served this state directory: a `!` warning while
[`collie cleanup`](#cleaning-up) lists a `check` no host is collecting, saying how many and
naming the first's Run and pid, with `collie cleanup --apply` as the fix. It never fails the run.

**Paired links**, where this Machine is paired: a failure where the listener could not
take its port. A link live over SSH passes, its detail naming why direct failed. A link
that waits on an SSH connection is a `!` warning with `collie machine connect <name>` as
the fix; it never fails the run, since a laptop just woken is in that state.

**Host herd**, where a host is running: the Herd it works for, or a `!` warning that
[it has none](#the-local-workflow-host) and its judgements will be skipped. It never fails the run.

The [Connection registry](#connections) adds optional `gitlab connection` and
`github connection` lines. An absent login is a note and a broken login is a warning;
neither line fails doctor. The separate forge prerequisite checks above still apply.

Two other Connection lines keep their names. **Helle**, where a loaded
workflow waits on it (`renovate` does): the credentials file the Helle MCP wrapper sources,
`~/.config/helle/env` (or `HELLE_ENV_FILE`), whose token is tried against
`https://helle.cego.dk`'s `/me`; a `HELLE_API_URL` line in it is ignored. **A
Linear MCP server**, where a workflow routes a step to Claude: Claude's user, local and
project settings, plus Codex and OpenCode configurations, matched by name or URL.
Each has three states, and the glyph says which: `✓` there and working, a note
with the setup command when it is not set up at all, and `!` — set up and not working, a
file without a token, a token Helle refuses, a settings file that is not JSON —
with the file to look in. Neither ever fails the run: the bundled `implement` and `review`
need neither. A run that does need one is refused at `collie run start` with the same
detail and fix, before any tab opens.

The skills and harnesses come from the loaded definitions rather than a list in the code,
so a forked workflow naming a different skill is checked against that one. Every executable
it looks for has to be executable, not merely present: a shim without its bit set fails
with permission denied at the point of use, which is the confusion this command exists to
end. It fetches before answering whether the checkout is behind, because you are waiting
on it.

It exits non-zero when a prerequisite is missing, so it can gate a script of your own. A
checkout that is merely behind its remote is not one of those: it is reported, with
`collie upgrade` under it, and the run still passes — the same line the Control Plane
shows rather than sends. `--json` carries the same checks as data. `setup.sh` ends by
running it, and exits with its status: the last word of an install is either that
everything is ready, or what is missing and how to fix each one.

## The local workflow host

```sh
collie host --dir <state-dir>
collie host restart [--dir <state-dir>]
collie host profile [--for <duration>] [--top <n>]
collie host rollback [--dir <state-dir>]
```

The process durable work runs in. Nobody is expected to type the first: a client that needs
a host and finds none starts one, detached, and leaves it running — so the work outlives the
command, the board or the chat turn that asked for it. Typing it is how you watch one in a
terminal.

Both an initial start and `host restart` (including starts from Desktop) launch the host
through the operator's login shell (`$SHELL -lc 'out=$1; shift; exec "$@" >>"$out" 2>&1' ...`)
so the host inherits the login `PATH` (such as `mise` shims for `gh` and `glab`). Execing the
host inside the shell preserves literal arguments, the restart marker and owning PID; a host
failure after exec reports the same diagnosis. When `$SHELL` is unset, missing, not executable,
or a non-POSIX shell (`fish`, `csh`, `tcsh`, `nu`, `nushell`, `pwsh`, `elvish`, `xonsh`, `ion`,
`nologin`, `false`), Collie falls back to direct start through `/bin/sh -c` with the caller's
environment.

`host restart` replaces the host that owns the state directory (this installation's by
default) with this install's: it asks the owner to hand its running checks over and to stop,
kills it if it is still there five seconds past its stop grace, starts a host, and waits until
that one answers. From before it signals the owner until its host answers it holds
`<state-dir>/host.restarting` (its pid and process start): any other client that finds no
host answering while a live process holds it starts none and waits up to 30 seconds for one
to answer, so the host that comes up is the restart's, with the restart's environment. A
client that finds no host answering claims the same marker before it decides to start one and
holds it until its host answers, so a restart begun meanwhile waits for that host and then
replaces it. A second restart waits its turn; a marker whose holder has died is ignored, and one that cannot
be read makes the client fail naming it. It prints the old
and new pid and build, `data.before` and `data.after` under `--json`; `after` is the
process that owns `host.lock` and answers on the socket. If that is not the process the
restart started, such as a host started by hand or by an older client, the restart fails with
that pid and says it did not start with this restart's environment. With no host running,
`before` is null and it says it started one. A host it
stopped is named with its pid and the build it answered with or recorded. Nothing about a
Run is touched: the
new host recovers what the old one was doing, exactly as on any start, so a parked Run is
still parked and a step that was cut short runs again. A check the old host was running is
handed over to the new host, which collects it and writes its one Verification: the check's
process runs on. That is only when this install's build is at least the host's own, and only
for a check the host supervises — whatever asked for it, a Run's gate, an agent's or a
human's `collie verify`. At the host's own
build only a client of the host's own installation hands over; a same-build restart from
another installation, or from a development checkout, ends the check, and it runs again.
A check the host does not supervise, such as a measurement's, is ended by any stop and runs
again. One a host left without ending it, because it was killed or crashed, is ended by the
next host to start, named in the Run's log, and runs once more. A restart asked for by a
client older than the host is refused, naming the build the host runs, and changes nothing. It
signals nothing while an owner has not said which build it is: it waits up to five seconds
for a `host.build` that names the pid and the start token `host.lock` holds, and reports
`HostUnavailable` with the owner's pid if the record never names it — one that arrives in the
wait is judged by the version and installation rules like any other, a newer build as
`HostVersionMismatch`.

`host profile` samples this installation's running host for `--for` (60 s by default; `500ms`,
`90s` or `5m`, at most 10 minutes) and prints its `--top` functions (20 by default) by self
time, each with its share of the samples and its location, after the process's and the main
thread's CPU over the window and the path of the `.cpuprofile` it kept under the state
directory's `profiles/`. Then it prints the `--top` SQL statements by the time they took to
run, each with its calls, the rows it returned and the innermost span that issued it: a sampled
stack ends in the run loop, so this names the reads the functions above were doing and the
traced function that drove them. The same SQL from two spans is two entries; one run outside
any span is listed under `(no span)`. Last it prints the `--top` spans by the main thread's CPU the host's scheduler used inside `turn`
running their fibers, each with that CPU time and its share of the main thread's: the time goes
to the innermost span running as it is used, a fiber in no span's to `(no span)`, and a turn's
work outside any fiber to none. Only turns inside the window are counted. `data` under `--json` is `{ "path",
"windowMs", "cpu": { "processMs", "mainThreadMs" }, "functions": [{ "name", "location",
"selfMs", "share" }], "statements": [{ "sql", "span", "calls", "rows", "ms" }], "turns": [{ "span",
"ms", "share" }] }`. A window over 10
minutes, or a `--for` that is not a duration, is `invalid_input`; a second profile asked for while
one runs is `invalid_state`. Neither refusal stops the profile running. The client, here or through
`--machine`, waits for the window and a minute more, since a host ranking a long profile answers
nothing until it is done, and fails if no profile has come by then. See
[Tracing the host](internals.md#tracing-the-host) for when to use it.

`host rollback` is for going back to an older build. A Run's own records, such as its
Steps, its audit trail, its Intent and its steering cards, are rows in the state
directory's `host.db`; a build from before that kept them as files in the Run's
directories and does not read the rows. `rollback` writes every Run's records back to
those files, each dated by when its Run last did work, removes the file of a fact the host
has since removed, writes each Step's usual times back to `step-durations.json`, then
drops the records' tables, so the next upgrade imports the files
again. A state directory a later build has migrated further is refused with
`invalid_state`, naming that migration, and changes nothing: roll that build back first. It needs the state directory
(this installation's by default) to have no host: with one running it is `invalid_state`,
and it changes nothing. A state directory whose records were never moved into `host.db`
is left alone and said so. `data` under `--json` is `{ "dir", "done" }`, with `done`
`rolled-back` or `not-migrated`. Run it with the newer build once its host has stopped,
then start the older one. An older build started without it reads the files as
they were when the newer build first started.

A host works for this Machine's core Herd, found through `HC_SOCKET`, core's config or
`HC_SESSION`. Its canonical socket path keys judgements and cross-run checks. A host
that cannot identify its Herd says so in `host.log` and `collie doctor`; judgements it
cannot make are skipped. Start core with `hc server start` and restart the Collie host
if it was started with the wrong environment. Old `HERDR_*` variables are ignored.

A host a client started has no terminal, so its own stdout and stderr — a crash's stack
trace among them — are appended to `host.out` in the state directory, beside `host.log`.
Like the log it is kept to about 1 MiB, with what came before it kept once as `host.out.1`.

One host owns one state directory, and the pid lock beside its SQLite decides which. Start
four clients at once and they converge on one owner; the three hosts that lost the lock
exit without touching anything. A lock left by a host that crashed is broken and taken
over — by its recorded start time, so a pid that now belongs to an unrelated process is
never adopted and never signalled.

Clients talk to it over a unix socket in that same directory, with Effect's own RPC: the
same schemas at both ends. Nothing listens off the Machine until another Machine pairs with
it and dials it; then the host also listens on port 47217, over TLS, for that paired
installation alone, and declares each channel it takes on its own socket
([ADR-0057](adr/0057-a-machine-reaches-another-over-a-paired-link.md)). It answers `identity`,
`discover`, `load`, `registrations`, `status`, `run`, `runs`, `watch`, `recover`, `offers`, `grant`, `steer`, `shown` (what `run show` prints) and, for pairing, `invite`, `pair`, `forget` and `peers`, plus `refresh` for release levelling — one
registry, in front of as many clients as ask. `run` and `runs` are the read model the front
doors show; `watch` streams it, current state first and a whole state each time; `recover`
registers what current files now allow and hands over what is outstanding. One fiber in the
host asks the engine about the work it has not finished, on a schedule every client shares,
and speaks up when anything a run shows has changed, so watching costs the same whether one
client is looking or the whole board is. Closing a client cancels nothing it started;
stopping the host with `kill` leaves suspended work suspended, and the next client starts a
host that picks it up. A stopped host gives running steps five seconds to finish and then
exits regardless, letting go of its lock; a step it cut short runs again under the next.

The operations above are `HostRpcs`: internal, and a Collie client of another build stops
before sending them anything. Beside them on the same socket is `FrontDoorRpcs`, the door
any front door uses whatever its build or computer, declared with its Schemas in
`src/board-model.ts`. `board` streams the board: a `Snapshot` (the state directory's
`installation` id, `build`, `development` — `<version>+<sha>`, only where the host runs a
development checkout — `protocol`, the `herds` — this Machine's core Herd, by `id` and
optional `name` — and every TaskView), then an `Upsert` or a `Remove` keyed by Task
id for each change, each with a `seq` higher than the last. A client that reconnects gets a
fresh snapshot. The host builds one board, from when it starts, for every client and for
its own merge watch and News. A client that subscribes is sent the last board published at once, without waiting for a build
under way; what changed since reaches it as the changes that follow. `boardFresh` answers one
snapshot that covers every change seen before it was asked, so a caller reads its own writes:
at once when no build is owed, or once the build under way or owed is done. `collie board`,
chat and Collie's tools read it that way. It builds again when a Run is recorded, from any door, when
one of its records in `host.db` is written, when a file under one of a Run's own directories is
written (`runs/<id>`, `agents/<id>` or `evidence/<id>`), when a
file anywhere else under its state directory is written that a build or a Run's record read,
or that is in a directory one listed, when core pushes a terminal or agent status event
that changes an agent's pane id, name, status or cwd, or the roster's order, when the engine writes a Run, and when the earliest time a
kept card shows is due to change, such as a Finished Task's archiving: one build at a time, with what changes meanwhile folded into the
next. Only the cards of the Runs, Tasks, merge requests, branches, checkouts and module
directories a write names are derived again. A core that cannot list its agents leaves the
last roster standing, read again five seconds on. The host's own
bookkeeping builds nothing: lock and temporary files, `host.log`, `host.out` and their
rotations, the database's WAL and journal, `ssh/`, `compaction/` except each agent's
`questions.jsonl`, and the trails no build reads, such as `usage/`'s. Nor does a file growing in a Run's `handoffs/` or in
its evidence's `verify/` logs, though one created or removed there does; a Run's open
detail follows every write under its own `handoffs/` and evidence. The other operations,
`runs` and `run` among them, read fresh. The
installation id is written once, by the first host to own the directory, and survives
restarts and upgrades.

The host also runs what nobody has to have a pane open for: the merge watch, which asks
the merge request's forge, GitLab or GitHub, about each waiting one, a fan-out's Repo
runs' included, every 5 minutes and records a merge, a Repo run's on that Repo run; each Herd's
News, which it also supersedes once an item's cause no longer holds; and the
[cleanup](#cleaning-up) sweep, every ten minutes.

The operations that change a Run are on `FrontDoorRpcs` too: `start`, `answer`, `control`
(a hold or a stop, set or cleared, and every watcher hears about it), `resume` and
`invoke` (an offer). Two reads tell a front door on another computer what those take:
`offers`, what a Run offers to do next as its module decides now, with each offer's
arguments as JSON Schema; and `workflows`, what may be started in a project and the Inputs
each asks for. A third, `definitions`, reads every Workflow and Persona in the host's
shipped and user Layers in full: each module as `workflow show` reads it, with its own file
and the Markdown beside it named `<stem>.md` or `<stem>.<anything>.md`, the modules that
would not load, each Persona as `persona show` gives it, and the Persona files that would
not load. It typechecks nothing. `start` then takes what a human typed in `text`, and the host settles it
against the workflow's own schema. `usage` reads this Machine's [Usage readings](#usage),
`models` its [Harness catalogue](#models), and `connections` its [Connections](#connections).
`schedules` reads this Machine's [Schedules](#schedules), and `changeSchedule` adds one,
paused or not, or pauses, resumes or removes one, under a request id and the asker's Actor.
`cleanup` reads what a sweep would remove and keep, and
`sweep` sweeps now, recorded with its Actor in the state directory's `cleanup/operations.jsonl`
as well as in `cleanup.jsonl`. `claimedInHelle`, which Desktop's `collie_helle` sends after
a claim, drops that project from every Run's Helle claim record, recorded in
`helle/operations.jsonl` and in each Run's own trail. `grant` and `steer` stay on `HostRpcs`. Each takes a request id, and the same id twice is one operation. A
channel first sends `declare` with its front door, and the host stamps every operation on
it with that, as a line of the Run's audit trail in `host.db`: the operation, the request, the
Actor and what came of it ([ADR-0039](adr/0039-every-operation-records-who-asked.md)). A
channel that declares nothing is `cli`. The historical `session` field is accepted for
older clients and ignored; operations use this host's core Herd. A `chat` channel may carry `conversation` and `said`,
the human's message that turn as its tool host heard it; the host puts both in the Actor of
everything done on that channel, the executors' own operations included.

```sh
collie bridge --as <board|desktop|chat> [--client <name>] [--machine <name>]
```

A front door on another computer reaches the host through this, run on the Machine — over
SSH for an unpaired Machine, or spawned locally for Local and a paired Machine.
With `--machine`, it pipes Local's relay to the paired Machine. It starts the host if none runs, handing
it the state directory and core environment, declares the channel as the front door it
was started as, prints
`collie-bridge-ready` on a line of its own, and from then on copies bytes between its stdio
and the host's socket. Whatever came before that line is a login shell's and is discarded.
The declaration is the bridge's: a `declare` of another front door on the channel is
refused, and the client at the other end never starts, stops or signals a process.
`desktop` is a human, as `board` and `cli-tty` are, and its Actor carries `from`: the
`--client` name and the SSH client address the bridge saw. `schedule` is the host itself
starting a Schedule's Run: no channel may declare it, and it is not a human.

So are the ones that write anything else: `confirm` (a proposal's id and content hash) and
`decline` (its id and content hash too), recorded in its Herd's proposals journal under the Actor; `dispose`,
what became of a Run's work; `steerAbout`, which has the evaluator turn free words about a
Run into actions and carries them out; `followUp`, which starts the follow-up the Run's
Workflow declares; `propose`, which records what chat was asked for as a proposal and
carries it out; `act`, which carries out board actions without a proposal, including Run
actions (`stop`, `resume`, `release`, `hold`, `answer`, `deliver`, `followup`, `take_offer`, `start`)
and Task actions such as `criterion_tick`; `reconcile`, which settles a proposal step nobody can account
for; `settleDelivery`, which does the same for a message to an agent; `focus`, which
selects a Run's newest live agent, or only the `agent` it names, and returns its core
terminal address as `core` and `pane`, with its agent name. A Run with no live core agent
is refused; no workspace or old controller is opened; `setSettings`, which writes the Flock's settings into
the Machine's `config.json`, each with its own edit's time and only where that is later than
the Machine's own last edit of the key, records when each was set in `settings-set.json`
and, when Desktop asks, that a Desktop gave them, and refuses the whole batch over any value `parseSetting` refuses,
would refuse ([ADR-0043](adr/0043-a-shared-setting-is-its-latest-edit.md)); `settings`
reads them back, each with when it was set; `sharedDefinitions`, which reads the user
Layer's shared definitions, each with its bytes in base64 (null for a removal) and the time of its
latest edit; `setSharedDefinitions`, which writes the Flock's where each is later than the
Machine's own, gives each written file its edit's time, keeps the file a write replaces
under `replaced/`, writes nothing through a link, and refuses the whole batch over any path
that is not a file directly in `workflows/` or `personas/`, or any malformed time or base64
([ADR-0061](adr/0061-a-users-definitions-are-the-flocks.md));
and `news`, which
hands one conversation its Herd's pending News, each item with its Significance, and
records it `read`, `sent` or `uncertain` for that conversation alone. Given `keys`, it hands
over every pending item and records only those keys: what Desktop's Flock chat actually
gave the model, out of a batch it put together across Machines. Actions travel as
JSON and the host decodes them. `collie confirm`, `decline`, `steer`, `run disposition`,
`run seen`, `proposal reconcile`, `run deliveries --reconcile` and `chat news --sent`, the board and
chat's tools all go through these, so the host is the only writer of what they record
([ADR-0040](adr/0040-the-host-is-the-only-writer.md)).

`collie act '<action-json>'` sends one board action. To tick an acceptance criterion, use
`{"kind":"criterion_tick","task":"<task id>","ticket":"<ticket id>","criterion":"<criterion words>","ticked":true}`.
Set `ticked` to `false` to untick it. Humans and agents use the same action, and the host
records who acted and when. Use a ticket and criterion from the current Task checklist.
The Task context shows the current spec's criteria or, if there is no spec, the criteria
from the newest Run that has a plan. Each criterion shows its newest tick. The host matches
criterion words when recording and reading ticks, ignoring changes in case or spacing.
Checks and gates ignore ticks when evaluating proof. See
[the acceptance criterion ADR](adr/draft-a-criterion-is-what-the-run-can-show-before-its-merge-request.md).

A `deliver` action with `"plan":true` sends comments on a Run's plan. Desktop sets this
when the drafts it sends are on the plan. Before the host hands the comments to anyone, it
keeps every file under the Run's `plan/` as an Artefact revision, read as the Artefact
index reads it: hidden files, paths that resolve outside `plan/`, and a `plan/` that
resolves outside the Run are left out. This happens inside the request's own delivery, so
only the copy of a request that delivers can keep it, and the revisions become the Run's
record, with who sent them and when, only once the delivery is taken. An edit the recipient
makes in reply is therefore always an edit since the send. If a plan file cannot be kept,
such as one over the 100 MiB Artefact limit, nothing is delivered: the action fails. Marked
sends to one Run go one at a time, so the newest send is the newest record. A replay of any
request the Run already took, marked or not, records nothing. A marked send after every plan
file is gone records an empty send, so the files removed before it no longer show. A `deliver` without the mark records nothing, and an older host
ignores the field.

After a marked send, the Run's plan panel in `runDetail` includes `sent`: `at`, `by`
(`name` and `origin`), the plan files `added` and `removed` since, and the files `revised`.
Each revised file lists its `sections`, compared as Task spec revisions are: by `#` and
`##` heading, each line trimmed, blank lines ignored, and a line moved within its section
unchanged. A line moved to another section reads as removed from one and added to the
other. A plan file whose content differs from the send reads as revised. Each page of the
record compares 256 KiB more of each side, so a file larger than the pages asked, at the
send or now, reads as revised with `truncated` and the sections of the part compared; ask
for another page to see further. A file's comparison is
kept until its size, modification time, change time or inode changes. If `plan/` is gone, every sent file reads as removed and the
panel's `spec` says the Run has no plan directory. A Run with no marked send has no `sent`.

`read` answers `collie_run`, `collie_receipts`, `collie_workspaces`, `collie_handover`,
`collie_task_changes` or `collie_change_diff` — and no other tool —
for the asking channel exactly as the Machine's Native chat would, with no board selection
standing in for a Run nobody named. It records nothing. Desktop's Flock chat reads through
it.

`progress` answers for one Run what its status does not carry: its Ready to release, the
forge's pipeline at its merge request's head, each operation's latest agent and whether
it has written its Output, and `mrs`, each merge request of its Task with its state, the head
it is ready at and what it waits on. `run show`, `run wait` and chat read it; `null` is a Run the host
does not have.

`runDetail` streams one Run's details while a record is open — intent, plan, review,
log tail, verifications, metrics, steering cards, the files it kept as evidence, its diff
and its merge request — current first, then again whenever they change. The diff is the
Run's branch against its merge base with the default branch, per file: the checkout as it
is while the Run works, the branch's commits once it has ended. The host keeps that in the
Run's directory as soon as the Run ends, with the branch head it was taken at, so a merged
branch or a pruned checkout does not lose it and a resumed Run that committed more is read
again. An untracked file reached through a link, or that is not a regular file, is listed
without being read. The review's findings come as
a list. The merge request is what the merge watch last read, asked again after 5 minutes or
when `refreshMr` is set. A Run that owns none of its Task's several merge requests, a fan-out's
parent among them, has `mrs`, each one's panel by wave, and `mr` is the first; `refreshMrId`
names the one `refreshMr` asks again about, and without it the first is asked. Large items are fetched by reference with `runFile`: `log`,
`review`, `diff:<path>`, `evidence:<name>`, `verification:<id>`, `plan:<file>`, `attachment:<name>` (one of the Run's attachments), `file:<path>` (read
only, from the Run's checkout) and `pipeline:<url>` (the status glab reads for a GitLab pipeline, or gh for a GitHub Actions run), text as it is and anything else as base64. Each answer is
at most 4 MiB from `offset` (or `length` bytes where asked) and says the item's whole
`size`, so a long log or a video is read in parts. A part of an item is base64 whatever it
is, so a character split across two parts is whole once they are joined. A reference is refused where it leaves
the directory it belongs to, links followed, or where it is not a regular file.

Five more answer a front door about the Machine's own files, every path absolute; the Flock
chat's file tools use them ([ADR-0011](adr/0011-the-conversation-is-a-native-harness.md#amended-2026-10-07-the-flock-chat-reaches-files)).
`readFile` hands over a part of a file, at most 4 MiB from `offset`, as base64 with its
media type and whole `size`. `glob` answers the files a pattern matches under a directory,
newest first, at most 100 and how many it `omitted`. `grep` takes Claude Code Grep's
arguments that make sense on a host (`glob`, `type`, `outputMode`, `ignoreCase`,
`lineNumbers`, `before`, `after`, `context`, `headLimit`, `multiline`), runs ripgrep where it
is on `PATH` and `grep -r` otherwise, and answers at most 100 lines. `writeFile` writes a
whole file, making its directory, and `editFile` replaces `oldString` with `newString`,
refusing one that is missing or, without `replaceAll`, not unique. Both take a request id,
the same id twice being one operation, are recorded with the Actor in
`files/operations.jsonl` under the state directory (its newest 1000), and are refused where
the file's real path is inside the state directory. The `Snapshot` carries `files: true`
from a host that has these; a client sends files to no host without it.

`upload` takes a file sent to this Machine in parts: its `name`, `size`, `sha256`, an
`offset` and one base64 part of at most 4 MiB. The host appends the parts under
`uploads/<sha256>/` in its state directory, checks the size and the digest on the last, and
answers the file's path, which a `start`, an `invoke` or a steer can then name as an
attachment; before the last part it answers `null`. A digest it already holds whole is
answered with its path at the first part, so the rest is never sent, under the name it was
asked for, and a part sent again is the same part, so a retry needs no request id. Parts are
taken one at a time. A mismatched digest or size removes what arrived and is refused, as is
a part at an offset other than what arrived (send it again from the start) and a file over
100 MB. Each upload is recorded with its Actor in `uploads/operations.jsonl`. Being asked
for a held digest renews its age, and the host's cleanup sweep removes an upload a week after it
was last asked for; Desktop trusts an upload's path for a day before it asks again. A `chat` channel's `declare` may also carry `attachments`, the names of the files
the human's message carried, which the host records beside `said`.

`protocol` is an integer, also in `identity`. An optional field, a new operation or a new
kind of message does not change it, and a client reads a kind it does not know as
`Unknown` and skips it. A removal or a change of meaning bumps it, and from then on the
host serves its current version and the one before; version 1 has none before it.
Version 2 changed two meanings: a `chat` channel's repeated `declare` replaces the words it
speaks with rather than being ignored, and `news` with `keys` settles only those. A version
1 client repeats no declaration and sends no `keys`, so it is still served as before.
Desktop's Flock chat writes through no host older than version 2, and says so.
Version 3 removes the `gate` Decision. A version 2 client is still served because it never
receives one.

`discover` and `start` name the project asking, because one host serves the machine and a
project's own `.collie/workflows` is its own: two projects can run different implementations
of one public id at the same time, each on its own registration.
[`sdk.md`](sdk.md#where-a-module-lives) is where a module is saved and when an edit takes
effect.

`start` carries the author's input in two halves — `input` for values that already have a
type and `text` for values as a human typed them — and `options` for the host's own names
beside them. The module's own schemas settle all of it there, because that is where the
module was loaded; what they refuse is `invalid_input` naming the field, and the row keeps
what they settled rather than the text it arrived as.

`start` also names the caller's `request` — its own id for the work it is asking for — and
answers with the run that claim became. Sending it again is that same run rather than a
second one, whether the first attempt was answered, lost, or interrupted by a host that
died mid-start; sending it with other arguments is `RequestConflict` rather than a quiet
change of mind. A host that died after asking for the run's checkout or workspace, and
before recording what it got, cannot tell whether one was made: that start is refused
with what may be left behind, and keeps its claim, so the same request never makes a
second one. A start the engine does not take within thirty seconds is refused saying so,
and stays recorded: the next host start hands it over under the same claim. The rows behind
that are in the same SQLite file as the engine's own, and
[ADR-0017](adr/0017-one-request-is-one-run.md) is why each of them is there.

It says which build it is, and which installation it serves. A client newer than the host,
from the same installation (after `collie upgrade`), stops it and starts itself in its
place; a host still there five seconds past its stop grace is killed, and its work is
recovered by the one that replaces it. A host that does not answer is replaced the same way
when the build it recorded in `host.build` is older. A client older than the host is refused,
naming the build the host runs — the build the host recorded in `host.build` when it does not
answer — and sends nothing: an old shell never downgrades the host. A build from before that
refusal has none of it and still sends a plain stop signal, which a host cannot attribute and
must honour: it ends the running check, and the older build serves until a client of this
build replaces it again. A client of another
installation is told the installation that host serves and to point `COLLIE_STATE_DIR` at a
directory of its own, and sends nothing else; the host's build is in the refusal's
`data.host`. A host of another installation that does not answer is refused on what it recorded: a
newer build is `HostVersionMismatch`, as any newer host is, and an older one is
`HostUnavailable` with whether anything owns the directory, because only this installation's
host is replaced. A silent host of another installation is therefore left running. That
includes a checkout under
development, which is pointed
at a state directory of its own rather than replacing the installed host. Such a
checkout's host also says `development: "<version>+<sha>"`; a release's does not.
A host that cannot be started at all, or that takes a connection and does not answer within
five seconds, is `HostUnavailable`, with whether anything owns the directory — unless the
build it recorded is newer, which is `HostVersionMismatch` whichever installation that host
serves. [ADR-0015](adr/0015-one-local-host-owns-a-state-directory.md) is why each of
those is the way it is.

`COLLIE_HOST` names the command a client starts a host with — one path, or a JSON array of
the executable and its arguments. Unset, it is this executable.

`COLLIE_HOST_STOP_GRACE` is how long a stopped host waits for running steps before it exits
anyway, as a duration (`5 seconds` unset). It bounds every end of a host: a stop signal, its
lock or state directory gone, or the process it watches exited. A check the host is running
is not waited for to finish: it gets SIGTERM as the host starts to stop and SIGKILL in the
grace's last fifth, records nothing, and runs again on the next host. Where that SIGKILL and
its last look for a check's processes are still under way when the grace is up, the host
waits for them, at most three seconds more, so it exits within three seconds of its grace,
well inside the five a client gives it before killing it. A check asked for once the host has
begun to stop is not started.

`COLLIE_HOST_CRASH_AT=admitted|executed` is for the recovery proof alone: the host kills
itself in one of the two windows a start has — with the run recorded and the engine not yet
told, or told and the receipt not yet written — so that recovery is demonstrated rather
than argued. Nothing else sets it.

## Authoring against the SDK

`workflow create` and `workflow fork` write `package.json`, `tsconfig.json` and
`collie.d.ts` beside the module, and install the toolchain with the executable's own
embedded Bun — so typechecking a module needs neither Bun nor Node on the machine. A
`package.json` or `tsconfig.json` already there keeps everything of yours: the `effect` and
`typescript` it lacks and the `collie` path mapping are added to it. One that is not plain
JSON is left alone, and the answer says what to add. `workflow check` typechecks each module and
reports each diagnostic with its file and line; an error in one module says nothing about
the one beside it. With nothing installed to check with, that is `ok, not typechecked`
rather than a module reported as fine.

The `effect` the toolchain pins is the one the host runs, and at runtime the executable
serves its own `effect` and `collie` to the module it loads, so what an author typechecks
against and what executes are the same Effect.

### A shell over a front door

`shell({script, stdin?, request})` runs a script in this Machine's login shell. It returns
`{code, stdout, stderr}` and is bounded at ten minutes, including waiting for another
shell call. More than 1 MiB of combined output is refused. A process that ignores termination
is killed after one second. The host records its Actor and
request in the shell audit. Stdin is hashed in the request record, so tokens passed on
stdin are not copied into it. Desktop uses this operation for a paired Machine's
commands and credentials.

Hosts share settings without Desktop. When paired releases differ, the newer host
upgrades the older one through `shell`. The `refresh` operation starts the
older Machine's own new CLI detached; that client replaces its host. Clients wait for
levelling within five seconds. Development checkouts are left alone and a mismatch names
both builds.

## An agent's commands

A CLI command in a registered Run agent's pane records `origin: "agent"`, with its Run,
agent name and Machine. An unregistered `COLLIE_AGENT` stays `cli`. MCP uses the same origin,
from the environment Collie writes at launch. A tool argument cannot name a sender.
`run show` lists the agent names that `--operation` and `collie_do deliver` take.
See [agents talking to each other](using.md#agents-talking-to-each-other).

`run deliveries <id>` finds the Machine that holds the Run, as other Run reads do.
Its `--reconcile` write is carried out there through the same host, under its request id.

## Artefacts

`collie artefacts` searches retained material through this Machine's configured routes,
including Runs absent from the board. `--machine <name>` limits it to that Machine.

```sh
collie artefacts --query notes --kind file --role handoff --unseen --limit 20
collie artefacts --run <installation>:<run>
collie artefacts --query notes --cursor <next>
collie run artefact show <installation>:<run> <id>
```

`--query` matches words in titles, descriptions, URLs, and source paths, the last of which
may be a word's start, without reading file contents. `--run`, `--kind`, `--role`, and `--unseen` narrow the results. Each JSON page
has `items`, `next` (null at the end), per-Machine `machines` coverage, and `complete`.
Keep the filters unchanged when using `next` as `--cursor`. Pages contain at most 200
entries and keep a stable order while the catalogue is unchanged.

Partial coverage names offline Machines, unsupported hosts, and Runs an older host is still indexing.
An empty partial page does not prove that no material exists. An ambiguous bare Run id
is refused with candidates. Qualify it by installation id or Machine name when reading,
refreshing, registering, or marking an entry. Installation ids survive Machine renaming.

`collie run artefacts <run>` lists retained attachments, plan files, evidence files, and
handoffs. It does not mark them seen. Each entry carries an id, revision, source dates
and provenance, host dates, availability, and its receipt.

```sh
collie run artefact show <run> <id>
collie run artefact refresh <run>
collie run artefact read <run> <id> --revision 1 --offset 0
collie run artefact seen <run> <id> --revision 1 --request-id inspected-1
collie run artefact unseen <run> <id> --request-id clear-1
collie run artefact register <run> --path /abs/report.md --request-id deliver-1
collie run artefact register <run> --path ./clip.mp4 --upload
collie run artefact register <run> --url https://example.com/report --title Report
collie run artefact register <run> --url https://claude.ai/code/artifact/<id> --kind claude-artefact \
  --provider claude --namespace <org> --resource <id> --version 3 --path ./export.md
collie run artefact register <run> --kind codex-site --provider codex-sites \
  --namespace <workspace> --resource <project-id>
```

`register` copies a file on the Run's Machine and tracks it; `--upload` sends a file from
this computer instead, as a retained snapshot. `--url` registers a link without fetching
it; `--provider`, `--namespace`, `--resource`, and `--version` name the hosted resource it
is, reported as given. `--title`, `--role`, `--description`, `--kind`, `--metadata` (JSON),
`--created` and `--updated` (ISO timestamps), and `--snapshot` (copy once, do not track)
are optional; `--id` retargets an existing artefact and keeps what it does not replace.
The reply is the address and the retained revision, digest, and size; a link with no
export has an empty digest.

`read` returns a base64 part of the immutable revision, capped at 4 MiB. Advance the byte
offset until the reported size is reached. Files are limited to 100 MiB. Inspect metadata
to verify the assembled size and digest. No read, refresh, or download marks material seen.
Use the revision actually inspected when acknowledging it. Reusing a request id replays
its result; changing its arguments conflicts. `--json` uses the normal CLI envelope.

See [Inspecting a Run's material](artefacts.md) for native presentation and tracking limits.

## Collaboration Threads

`collie ask`, `collie reply`, `collie escalate`, `collie notify`, `collie threads`, and
`collie delegate` run agent-to-agent and human-to-agent collaboration through host-owned
Collaboration Threads in `host.db`. The same operations are exposed over MCP as `collie_ask`,
`collie_reply`, `collie_escalate`, `collie_notify`, `collie_threads`, and `collie_delegate`.

```sh
collie ask task "Which migration owns this table?" --wait-seconds 60 --request-id ask-1
collie ask pm "Should we split this PR?" --request-id ask-pm
collie ask human "Approve production cutover?" --request-id ask-human
collie ask run:<id> "Follow-up question" --thread thread-<id> --request-id ask-2
collie reply thread-<id> "Migration 68 on main." --decision "Keep thread tables in migration 68." --request-id reply-1
collie reply thread-<id> "Amended spec." --spec-file SPEC.md --spec-expected 1 --spec-rationale "Drop XML" --request-id reply-2
collie escalate thread-<id> pm "Needs project-wide decision" --request-id esc-1
collie notify pm "Heads up: slice 3 ready" --task <task> --request-id notify-1
collie delegate "Inspect callers of foo" --mode read-only --model <model> --thread thread-<id> --request-id del-1
collie threads --task <task> --status open,waiting --last-seq 0 --limit 50
collie threads --cursors '{"<installation-a>":12,"<installation-b>":7}' --limit 50
```

`collie ask` opens a Thread (or appends a turn when `--thread` is given) and resolves logical
targets on the host: `task` routes to a live Task chat, else a live Planner Run in lineage,
else reopens a previously existing Task chat, else falls back to `pm` (or `human` if Unsorted);
`pm` wakes or starts the Project Manager urgently (bypassing quiet hours and periodic check-ins,
respecting only explicit `paused`, and falling back to `human` for Unsorted Tasks); `human`
immediately creates a standard Collie Decision linked to the Thread; and peer targets
(`run:<id>`, `run:<id>:<agent>`, `agent:<name>`) enforce same-Project boundaries and fail
cleanly when the target Run has already settled. Inquiries block inline up to `--wait-seconds`
(default 60, capped at 120; `COLLIE_ASK_WAIT` overrides the default); if still unanswered or
routed to `human`, `ask` returns `{ status: "waiting", thread, seq, turn, waitingOn }` and
records a `waiting_on_thread` control on the asking agent, pausing Output-missing reminders and
idle timeout clocks until a reply wakes it via Delivery. Hard guardrails cap Threads at 6 turns
and 2 hops (auto-escalating breaches to `human` with full Thread context) and keep locked
human-only grants (`merge_default`, `release`, `stage`) restricted to human approval.

`collie reply` settles an `open`, `waiting`, or `escalated` Thread turn, clears
`waiting_on_thread`, and wakes the asking agent inline or via Delivery. Passing `--decision`
(or MCP `decision`) atomically records a durable Task Decision in the same SQLite transaction and
links its id on the Thread message. Passing `--spec-file` / `--spec-expected` / `--spec-rationale`
(or MCP `spec_revision`) validates and persists the new Task Spec revision, embeds the `compareSpecs`
diff summary in the delivered reply, and re-syncs unread upcoming tickets into each live Implement Run's own `plan/` directory without mutating already-started tickets or the Task's frozen `plans/<revision>` folder. Answering a `thread:*` Collie Decision via
`collie run answer` settles its linked Thread the same way. When the human answers a Thread an
agent owned (from the CLI on a terminal, the board or Desktop), that agent is also told the human
answered it, so it stops working on the question.

`collie notify` appends a non-blocking notification to an existing Thread or Task Room and enqueues
it on an Effect `Queue` for warm-batched delivery without blocking the caller or forcing a cold
wake on sleeping targets.

`collie escalate` transfers an open Thread up the authority ladder (`task` → `pm` → `human`),
increments its hop count, and opens a standard Collie Decision when escalated to `human`. When
a recipient agent goes `idle` while owning an unanswered `delivered` Thread without replying or
escalating, the host sends one automatic reply reminder naming the Thread id; going `idle` a
second time times out the turn and escalates one rung up (`task` → `pm` → `human`, or
`timed_out` for peers).

`collie delegate` spawns a built-in lightweight [`helper`](workflows.md#helper) child Run inside
the caller's Task, linked to a new Thread or an existing `--thread`. It defaults to `--mode
read-only`, which runs in an isolated detached worktree seeded with the caller's working-tree
diff and untracked files so the helper sees uncommitted edits without being able to modify the
caller's checkout. Passing `--mode isolated-worktree` creates a detached git worktree from `HEAD`
for isolated edits and returns its path. Helper Runs inherit the `short` (`5m`) prompt-cache TTL
policy. A running helper can ask follow-up questions on the shared Thread with `collie ask` and
delivers its final report with `collie reply` (or its Run Output), after which the host closes its
pane and removes its worktree (`closes: "reported"`). Replying to an open question addressed to
the helper answers that question without closing the helper. When a parent Run finishes, stops, or
fails, the host tears down all active child helpers recursively, and active helpers are recovered
across host restarts. Guardrails cap each Task at 4 concurrent helpers (returning
`DelegationConcurrencyLimit` on overflow) and cap nesting at depth 2 (escalating depth-3 requests
to `human` with a Collie Decision). Reusing `--request-id` returns the recorded delegation
idempotently and rejects changed arguments with `ThreadConflict`.

`collie threads` lists Threads filtered by `--thread`, `--task`, `--project`, `--run`, or
`--status`. Scoped reads (`--thread`, `--task`, `--project`, or `--run`) and single-Machine
reads support incremental `--last-seq` (`last_seq > lastSeq` and `seq > lastSeq`) deltas that
include both new messages and status transitions. On a host with paired Machines, an unfiltered
read merges Threads from the local host and each paired Machine and returns per-host `cursors`
keyed by installation id; pass those cursors back with `--cursors '<json>'` (or MCP `cursors`)
for incremental reads. Passing a bare `--last-seq > 0` without `--cursors` or a scope filter
on a paired host is refused with `ThreadInvalidInput`, because each host maintains its own
`seq` sequence. When `--limit` truncates a merged read, each host's returned cursor is bounded
below its lowest dropped `lastSeq` so later delta reads do not skip dropped Threads.

Across paired Machines, `collie ask`, `collie reply`, `collie escalate`, `collie notify`, and
`collie threads` route over the peer-link channel to the Task's canonical owner host while
preserving the originating agent and Machine identity. When an owner host is transiently
unreachable, outbound Thread mutations (`ask`, `reply`, `escalate`, `notify`) are persisted in
the local peer-link outbox under their idempotent `--request-id` (reusing a request id with a
different payload is rejected) and replayed automatically with exponential backoff and on peer
reconnect without creating duplicate Threads or messages. If a queued `ask` is permanently
refused on replay, the host clears `waiting_on_thread` and notifies the waiting asker. Replies
settled on the owner host (by an agent or a human Decision) propagate back to remote waiting
askers to clear `waiting_on_thread` and wake them via Delivery.
