# Using Collie

This is the operator's guide: how to install Collie, start a run, read
the Control Plane, answer what a run asks you, and pick up where you left off. For the
vocabulary — Run, operation, host, Choice, Hand-off — see [`CONTEXT.md`](../CONTEXT.md).

## Install

One command, safe to re-run:

```sh
curl -fsSL https://github.com/cego/collie/releases/latest/download/setup.sh | sh
```

It needs `curl` and `openssl`, and no git or separate Herdr installation. `setup.sh` downloads the runner for this
platform (`collie-<os>-<arch>`) from the latest release, or from `COLLIE_VERSION`'s, and runs
it only once its `.p256.sig` checks out against Collie's release key, which is written into
the script; a tampered, unsigned or non-program download is refused before anything in
`~/.collie` changes. The runner then places the release it carries into
[the Collie directory](#the-collie-directory), `~/.collie` or `COLLIE_DIR`, through the same
path as `collie upgrade`, so a [clone install](#a-clone-install) there is migrated. The
release carries the [`hc`](cli.md#checking-an-installation) that `hc-pin.json` pins, the
oldest Collie works with, which placing it puts where upstream's installer would: `~/.local/bin/herdr-core` (or
`HC_INSTALL_DIR`), with `hc` beside it unless an `hc` is already on PATH. Then
`setup.sh` does its own work — configure Claude Code's status line unless you have one of
your own. The board and chat are core terminals the host
keeps ([The Control Plane](#the-control-plane)). Run from inside a checkout it does the same,
and never links that checkout. Placing the release ends in `prepare.sh`, the one routine that
prepares a machine; `collie upgrade` ends in it too, so a
prerequisite is added in one place:

| Step             | What it does                                                                                 |
| ---------------- | -------------------------------------------------------------------------------------------- |
| `runner`         | `install.sh`: the runner in `bin/collie`, and a `collie` shim on your PATH                   |
| `operator-skill` | Links the Collie operator skill into `~/.claude/skills/collie` and `~/.agents/skills/collie` |
| `skills`         | Installs and updates the skills the workflows require (below)                                |

Every step skips what is already in place, so re-running is a reflex rather than a
decision. `install.sh` writes the shim without changing PATH itself.

`setup.sh` ends by running [`collie doctor`](cli.md#checking-an-installation) and exits with
its status, so an install's last word is either that everything is ready or what is missing
with the fix for each.

**Upgrading from Herdr 1.** Collie uses core for every terminal and Machine. Old agent
registrations remain readable, but cannot receive messages or restart automatically as
core agents. `collie doctor` names these registrations; resume their Runs explicitly when
you want them to continue on core. Existing run history and the default state directory,
`~/.local/state/herdr/plugins/cego.collie`, stay in place. `COLLIE_ROOT` and
`COLLIE_STATE_DIR` are the installation and state overrides; old `HERDR_*` variables are
ignored. Restart an older host with `collie host restart` after upgrading.

**On a Mac.** The same command installs Collie on macOS. Its `darwin-arm64` runner
is the file a release ran on a Mac before signing it, signed ad hoc there if macOS would not
start Bun's build as it was. The logins `collie onboard` and Desktop run use macOS's own BSD
`script`, and nothing needs Homebrew's OpenSSL or GNU tools.

Collie's releases are public, so the install needs no token. A project that is not public — a
fork, or a mirror — answers an unauthenticated download with a sign-in page rather than a binary — with HTTP 200, which is why the install
checks that what arrived is a program rather than trusting the status code. A downloaded
runner is installed only once its signature from Collie's release key checks out. Any
`openssl` will do, macOS's own LibreSSL and OpenSSL 1.1 among them.

For one of those, the install finds a token in this order:

1. `COLLIE_TOKEN`, if you set it — a token that can read the repository:

   ```sh
   COLLIE_TOKEN=ghp_… sh prepare.sh
   ```

2. The login the host's own CLI already holds. For a GitHub release that is
   `gh auth token --hostname <host>`, and for a GitLab one `glab config get token --host
   <host>`. Which of the two it asks comes from the release URL: GitLab download paths
   carry `/-/releases/`, GitHub's carry `/releases/download/`, so a self-hosted instance of
   either is recognised by its shape rather than its hostname. If you have run
   `gh auth login`, the install needs nothing else from you.

The token is passed to `curl` through its config file on stdin rather than `--header`, so
it never appears in the process arguments that `ps` shows other users on the machine.

Without any token, a machine with bun builds the runner from source instead — which is what
a checkout does anyway, because its own source is what a release is cut from. A machine
with neither a token nor bun says so and stops rather than installing whatever came back.

`collie upgrade` does the same thing later. On a release it moves to the newest release,
or to exactly `--to <version>`, without git: the target's runner is downloaded into the
state directory's `runners/<version>/` with its `.sig`, verified against Collie's release
key and places its release into `~/.collie/release/`
([the Collie directory](#the-collie-directory)). A
[development checkout](#running-a-checkout-of-collie) is pulled instead (`--ff-only
--autostash`, so it never quietly merges local work and its uncommitted work rides
through). Either way it then runs the same `prepare.sh` steps and reports what each of them did.
A release that carries another pin of `hc` than the last one placed swaps it with
`herdr-core update --from` the carried binary, which restarts core and leaves its running
terminals alone, unless the installed `hc` is already at or past the carried version: that
one is never downgraded. One with the same pin leaves `hc` alone. An update that failed is tried
again by the next upgrade, whatever pin it carries. Collie never runs `hc update`
without `--from`, or `hc machine update`. A paired Machine upgraded to this release gets its
`hc` the same way. A pull it cannot do is reported
rather than installed over. The Control Plane and `collie doctor` say when a newer release
is out (`Collie <version> is out — collie upgrade`), or for a checkout how far it is behind
its remote, so you upgrade because you know you are stale rather than because you
remembered to. The board reads the newest release in the background at most every five
minutes, and says nothing when it cannot.

### The Collie directory

`~/.collie`, or `COLLIE_DIR`, holds three things
([ADR-draft-an-installation-is-the-release-its-runner-carries](adr/draft-an-installation-is-the-release-its-runner-carries.md)):

- `release/` is the installation: the runner at `bin/collie`, its version in `package.json`, the
  shipped workflows, personas, prompts and operator skill. The runner writes it, and every
  upgrade replaces it whole, which also repairs anything missing or damaged in it.
- `user/` is yours: your workflows and personas, `config.json`, settings and `verify.json`.
  The first placement creates it empty, and no upgrade writes it. `COLLIE_USER_DIR` moves it.
- `kept/` holds edits an upgrade found inside `release/` before replacing it, under
  `kept/<when>/` with their paths in the release. The upgrade names each one. A kept edit is
  no longer in force: to keep a change, fork the workflow or persona into `user/`
  (`collie workflow fork`, `collie persona fork`) and make it there.

### A clone install

A Machine installed before
[ADR-draft-an-installation-is-the-release-its-runner-carries](adr/draft-an-installation-is-the-release-its-runner-carries.md) has a git clone of
Collie at `~/.collie`. Its next `collie upgrade` places the release inside the clone, at
`~/.collie/release/`, and switches the `collie` shim, the operator skill and the
host over to it. It then removes the clone, leaving `release/` and `user/`, unless the clone
holds anything of yours — changes, files git ignores beyond what an install made, commits on
no remote, a stash, a worktree, or a live Run working in it. A clone kept for any of those is
left exactly as it was and named in the report; delete it yourself once you have what you
need from it.

A clone on Collie 0.49.0 or older pulls before it runs the new upgrade, and that pull can
stop on a conflict with a change of yours. Run the [install line](#install) instead: it
migrates the clone the same way, without pulling it.

### Running a checkout of Collie

Collie is developed in a checkout like any other project: clone cego/collie anywhere but the
Collie directory. To run your checkout's build as
this Machine's installation, run its own `prepare.sh`: it builds the runner from source
and points the `collie` shim at it. That checkout is then a
**development checkout**: `collie upgrade` pulls it with `git pull --ff-only --autostash`,
`upgrade --to` refuses it, and Desktop and paired Machines never upgrade it. To go back to
the release, run `~/.collie/release/prepare.sh`.

### Onboarding a Machine

`collie onboard` installs Collie, its bundled hc and Claude Code from a runner
alone: it places the release that runner carries into the Collie directory, as `collie
upgrade` does — migrating a clone it finds there, and downloading and verifying another
release's runner for a `--to` other than its own — then prepares it, and puts `~/.local/bin`
on PATH in your shell profile. Nothing it does clones the repository. It never runs sudo: a missing `git`, `curl` or `openssl` stops it with the command to run.
It then sets up what a Machine needs to work unattended: Claude Code logged in, glab logged in with a GitLab
token, a key of the Machine's own for pushing unless it can already push, Helle's
credentials and the Linear MCP — the last two unless `--skip` names them. Secrets come on
stdin (`collie onboard --secrets-stdin < secrets.env`), never as arguments. It ends in
`collie doctor`, and onboarded means doctor is ready. Re-running it
repairs only what is missing, and a development checkout gets the checks and the logins
alone. Login commands keep your session's environment so Claude Code can read its macOS
Keychain login. It adds no keybindings; the steps and their `--json` stream are in
[the CLI reference](cli.md#onboarding-a-machine).

### Your other Machine

Adding a Machine is all it takes for Collie on this computer to reach Collie on that one:
to core, with Desktop's **Add Machine** or `collie machine add <name> --target <ssh target>`.
The first `collie` command about one of its Runs — `collie run
steer <its Run> "…"`, say — or the first `collie --machine <name> …` pairs the two over that
machine's SSH login, which asks for its approval once, and then goes on to do what it was
asked. From then on the Machines talk over a TLS WebSocket the one you can dial (the VM)
listens for, with no SSH and no approval. A command that names a Run finds the Machine
that has it, so `--machine` is only for `board`, `run start` and `run list`. `collie machine
list` says which Machines are paired and whether each answers. `collie machine forget
<name>` forgets the pairing on both sides and removes it from core. A Machine missing
from core's roster stays paired: `machine list` says which core does not keep yet, and `collie machine connect
<name>` adds each. Each Machine records who asked for what in the
Run's audit, with the Machine it came from
([the CLI reference](cli.md#another-machines-runs)).

### The skills

The baseline workflows hard-require the skills they name and do not ship, and a missing skill stops
a run before its first tab opens. `prepare.sh` installs them for you with the
[skills.sh](https://skills.sh/) CLI (`npx skills`), from three sources:

- `https://github.com/mattpocock/skills/tree/main/skills/engineering`
- `https://github.com/mattpocock/skills/tree/main/skills/productivity`
- `https://github.com/addyosmani/agent-skills`

The CLI itself is pinned to a version, where the skills it installs are not: that is an
executable running unattended with your shell's privileges on every install and upgrade,
which is a different question from what a skill's text says. Bumping it is a deliberate
one-line change.

The first two sources are what that repository's own plugin manifest defines as its
official bucket. They are added by _path_, not as a list of skill names, so a skill added upstream
inside those directories arrives on your next upgrade.

They are installed globally into `~/.agents/skills`, which is the standard location and
the first place Collie's own skill lookup already searches — pi, codex and opencode read it
directly and get no special handling. Claude Code does not read it, so it is named as an
install target as well and gets a symlink per skill; nothing is copied twice.

**Versions float.** Every install and every `collie upgrade` takes the latest upstream
state; there is no lockfile and nothing is vendored here. The mechanism is the CLI's own
global update ([ADR 0005](adr/0005-skills-float-and-are-not-pinned.md) names it), so any
other skill you have installed globally is brought to _its_ own latest at the same time —
each from the source it already records, never repointed at ours. If one of those cannot
be reached, the step says so and stops there; the three sources above stay installed and
are not fetched again on the next run. The cost is real and worth
knowing: several steps read a skill's _output contract_, so an upstream change to what a
skill writes can break a workflow with no change on our side. The symptom is a step whose
output cannot be read, and upstream is the first place to look. The reasoning is
[ADR 0005](adr/0005-skills-float-and-are-not-pinned.md).

The CLI runs on the runner's own Bun (`BUN_BE_BUN=1 bin/collie x skills@…`), so no Node is
needed. The step needs the network, which is no reason to leave you without a runner: if it
cannot reach a source it says so in one line, the rest of the install completes, and
`collie upgrade` picks it up next time.

### Optional integrations

Two things a run can reach for that no install can set up for you, because both are a
login of yours. Neither is needed by the bundled `implement` and `review`, so `collie doctor`
reports them without failing, and a run that needs one is refused up front with the fix
rather than failing hours in.

| Integration | Who needs it                                                          | How to set it up                                                                                                                    |
| ----------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Helle       | `renovate`, or any forked workflow with `waits: helle`                | `HELLE_API_TOKEN=<token>` in `~/.config/helle/env`, the file the Helle MCP wrapper sources; Helle is always `https://helle.cego.dk` |
| Linear MCP  | `plan`'s "Offload to Linear"; `implement` given a Linear issue or URL | `claude mcp add --transport http --scope user linear-server https://mcp.linear.app/mcp`, then log in when Claude Code asks          |

Doctor tells the two failure modes apart. Not set up at all is a note under a `✓`, with
the command above. Set up and not working is a `!`: a credentials file without a token, a token Helle answers 401 to, a host that does not answer, a `.claude.json` that is
not valid JSON. Each names the file to look in. `collie run start` asks the same two
questions for the workflow it is about to run and refuses with that detail when the answer
is no — a Run that would only find out at its merge step is not started.

### Working with bodil

Collie has no bodil option. A `bodil` workflow wraps `implement`: it runs
`bodil remote up --detach`, has implement work in bodil's own worktree on bodil's branch,
and leaves the instance up to check the change in. The module is in
[`docs/sdk.md`](sdk.md#a-checkout-another-tool-makes). Save it as
`~/.collie/user/workflows/bodil.workflow.ts` until bodil's own install script links it, then:

```sh
collie run start bodil --input plan=… --input brands=happytiger
```

`--input name=<name>` names the instance; without it the Run's task name does. However the
Run ended, `bodil remote down <name>` takes the instance down once you are done with it.

### Environment variables

| Variable                  | Contract                                                                                                                                     |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `COLLIE_DIR`              | The [Collie directory](#the-collie-directory), holding `release/`, `user/` and `kept/`; defaults to `~/.collie`.                             |
| `COLLIE_RELEASES`         | Where releases are published, for a mirror; defaults to `https://github.com/cego/collie/releases`.                                           |
| `COLLIE_TOKEN`            | Token used to download a release asset. Optional where `glab` or `gh` is already logged in to the release host.                              |
| `COLLIE_BIN_DIR`          | Where `install.sh` writes the `collie` on your PATH; defaults to `~/.local/bin`. `collie doctor` looks there for a shim that is not on PATH. |
| `CLAUDE_SKILLS_DIR`       | Claude Code's skill store, where `prepare.sh` links the operator skill beside `~/.agents/skills`; defaults to `~/.claude/skills`.            |
| `COLLIE_RELEASE_BASE`     | Base URL from which `install.sh` downloads `collie-<os>-<arch>`.                                                                             |
| `COLLIE_CWD`              | Working directory passed to the board, chat and agent processes; also re-roots a CLI run.                                                    |
| `COLLIE_HOST`             | Host executable for development and tests: one executable path, or a JSON array containing the executable and arguments.                     |
| `COLLIE_PROC`             | Where the host reads `meminfo` and `pressure/memory` instead of `/proc`, for tests.                                                          |
| `COLLIE_DF`               | A file the host reads as `df -Pk`'s answer instead of running `df`, for tests.                                                               |
| `COLLIE_MEMORY_EVERY`     | How often a start held for memory reads the Machine again, for tests; 15 seconds unset.                                                      |
| `COLLIE_CONFIRM_GRACE`    | How long an idle agent may leave a sent prompt untaken before its Run parks, for tests; 15 seconds unset.                                    |
| `COLLIE_PEER_TICKET_LIFE` | How long a dial-back ticket a host mints stays good, for tests; 10 seconds unset.                                                            |
| `GITLAB_USER_LOGIN`       | Who a generated branch is namespaced under on GitLab. Unset, Collie asks `glab` who you are for this checkout's host.                        |
| `GITHUB_ACTOR`            | Who a generated branch is namespaced under on GitHub. Unset, Collie asks `gh` who you are on github.com.                                     |
| `HELLE_ENV_FILE`          | Where Helle credentials are read from; defaults to `~/.config/helle/env`. See [Optional integrations](#optional-integrations).               |

## Start a run

1. Start it from Desktop's board, or run `collie run start <workflow>` from the checkout you want to work on.
2. Pick the workflow in Desktop, or name it to `collie run start`. See
   [Workflows](workflows.md) for what each one is for.
3. One question: **What do you want?** Your words fill the workflow's one launch Input
   where they are a value of its kind — any words for `plan`'s goal or `implement`'s work
   source (a plan directory, a Linear issue, or the words as text), a merge request URL,
   an iid or a branch for `review`'s target, a URL or an absolute path for `renovate`'s
   repository. Every other Input is inferred from the branch, open MR and earlier runs, or
   left empty; nothing else is asked. A start still missing a required Input is refused
   with the reason. A workflow that takes no Input starts from the menu alone.
4. Where anything was inferred, one row says where the run starts and each Input as
   `name = value (inferred from …)` or `(given)`: confirm it to start it, or cancel to start nothing. A
   start with nothing inferred starts at once. The run records which Inputs were inferred,
   and `collie run show` lists each with where it came from. A workflow with a
   [Reach](../CONTEXT.md) — how far it goes before it asks, `plan`'s and `implement`'s
   `then` — offers one such row per choice instead, even with nothing inferred: `plan`
   **Ask when the plan is written** or **Build it**, `implement` **Ask at the merge
   request**, **End at the merge request** or **Release it**. The row you start from is
   remembered for that workflow in that project, or for the Projects root where the start is
   rooted there, across the Flock, and offered first next
   time; with nothing remembered the first row asks, as before. Telling chat to start one
   does the same: it passes how far you said, else the remembered choice.
5. The run's card appears on the [Control Plane](#the-control-plane).
6. Each agent starts in its own core terminal, in the checkout the Run works in, labelled
   with its Run, Task and role. An operation that reuses an agent opens nothing.
   The run's card on the board says what it is doing,
   and its agent list says what each agent is doing.
7. `plan`, `architecture`, `review` and `implement` end in a question — **What next?** —
   answered from the run's card's answer menu, with `collie run answer`, or in chat, unless
   the start said how far it goes: **Build it** and **End at the merge request** or
   **Release it** answer it at launch. Otherwise a question is asked when the run reaches
   it, so you decide with the work in front of you.
   `collie run resume <id>` asks the host to pick a run that is still going back up.

The same operations are available without opening UI, which is how an agent drives Collie:
see [CLI](cli.md).

### Credentials never go in a goal or a steer

An agent reaches GitLab or GitHub through the forge login its Machine already has: `glab
auth login` or `gh auth login` in a terminal, or Desktop's credentials when it onboards a
Machine. A token pasted into a goal, an Input, a constraint, a steer, a follow-up, an answer
or a review comment is never needed, and it would outlive the Run in every file Collie keeps.

So Collie takes it out before it writes or forwards anything. A value shaped like a GitLab,
GitHub, AWS, Slack or API token, a JWT, a bearer token or a `NAME_TOKEN=…` assignment is
replaced by its kind, such as `<gitlab token>`, and the operation goes ahead with that in its
place. Whichever door it came in by — the CLI, chat, the board or Desktop — says what it
removed: "removed 1 credential-shaped value(s): <gitlab token>". The same list redacts chat
and cards (`src/redact.ts`). An agent's own harness transcript is not Collie's to
write, so a value an agent prints there stays in it.

### Agents talking to each other

Every Run's agent has Collie's tools and knows its own Run, agent name and Machine.
To ask another agent, use `collie_do` with a `deliver` action naming its Run, agent and
words. From a shell, use `collie run steer <run> --operation <agent> "<words>"`.
The Run id finds the Machine that has it; no Machine prefix is needed.

The message names its sender and gives the reply address. The answer is another recorded
Delivery. An implementer asks its live planner this way, using the address in its prompt.
`collie run show <run>` lists the agent names that both routes take. `collie run list`
lists local and live peers' Runs, and says which peers were away. Native chat can read
another Machine's Run the same way, and `collie_herd` can name a `machine`.

### Asking another Machine to investigate

An agent working on the VM can start `investigate` on the laptop through `collie_do`,
with `machine: "mk-laptop"`, `workspace: "cego/collie"` and
`inputs: { goal: "Why does the Machines page show vm-mk behind?", branch: "mk/desktop-fix" }`.
Push the branch first. From its shell the same start is:

```sh
collie --machine mk-laptop run start investigate --input workspace=cego/collie --input branch=mk/desktop-fix --input 'goal=Why does the Machines page show vm-mk behind?'
```

The laptop finds its own repository under its Projects root and fetches the branch.
One investigator runs there. The host sends the result to the requesting agent without
polling, records whether it arrived, then closes the investigator. It also closes the
Task record when no other Run needs it. A stale local branch or local
changes are refused, preserving that work. `run show` and the record say who started it
and whether its report was delivered. Start another investigation to ask again.

Once Schedules are implemented,
`--machine` will also add, pause and remove a peer's Schedule. Its own host fires it;
this change adds no scheduler.

### Tasks: one record per piece of work

Starting a workflow starts a **task**, which groups the plan, the implementation it chains
into, the review and any follow-up. Its agents are core terminals labelled with that task.
Starting work does not take you away from what you are looking at.
A start about a branch a task already works — one placed on it, or reviewing it — joins
that task wherever you start it from. Any other fresh start makes another task.

To put more work into a task you already have, continue it rather than starting fresh:
`collie run start --task <id>`. A mutating workflow still gets its own worktree.
A workflow name or a similar label does not continue a task, and renaming one changes
nothing about what belongs to it.

Cleanup closes a Finished task's record after an hour. Conversations and reviews remain
available until the task's retention period ends. A task groups work; the worktree below
provides file and branch isolation. Historical workspace ids remain readable and create
no external workspace.

Stopping a run stops its own agents where their work runs.
A Codex agent works in the App Server Collie started for it, so its running turns are
interrupted there and its pane is closed only once nothing of it is left running; one
that will not stop is named in the failed stop, with its pane left open. Claude, Pi and
OpenCode agents work in their terminals, and closing the terminal stops them. `run resume`
starts the work again in its recorded checkout. A checkout that has gone leaves the run
parked, saying so, until you restore it or start again.

While a step awaits its Output, Collie also checks the process of its managed server.
If that process has exited and its endpoint no longer answers, a terminal still marked
working does not keep the Run waiting indefinitely. Collie proves the old worker quiet,
closes its exact terminal and starts the same step again in the same Run and checkout.
A recorded conversation is resumed; otherwise the replacement starts a fresh
conversation with the original step. A Claude conversation is resumed only when Claude
wrote it: Claude writes one on its first turn, so an agent stopped before that starts a
fresh conversation under its recorded session id. Collie looks for it in, and starts Claude with, the role's `CLAUDE_CONFIG_DIR`, else the host's; with neither, Claude starts with the variable unset and its `HOME` set to the role's, else (when the role sets none or a blank one) Collie's own, and its conversations are looked for in `.claude` under that `HOME`. Where the role holds `CLAUDE_CONFIG_DIR` in an environment file, or the directory cannot be read, Collie resumes without checking. An Output that arrives while the old worker stops
is collected without starting a replacement. A live server, an uncertain identity or an
unanswered health probe never authorises a second worker. Where the platform cannot
establish that an exited server's child processes have stopped, the Run parks with that
reason and keeps the terminal and control record for recovery. A process that exits while
being inspected is ignored only when the operating system proves its PID is absent;
an unreadable live process still prevents recovery.

Uncertain server health parks within the readiness budget, while collection keeps
watching for late usable Output. Existing delivery receipts retain their uncertainty;
a server exit does not establish whether an earlier message was received.

See [ADR-draft-an-owned-server-is-checked-apart-from-its-terminal](adr/draft-an-owned-server-is-checked-apart-from-its-terminal.md).

### What a task workspace is called

The name is worked out, not asked for: `<Project or theme> | <what this work is>`, for
example `Collie | Complete the hc migration`. Collie reads your existing Task labels,
and where several of them already share a prefix for this
repository it uses that prefix, spelled the way you spell it — so a second task for the
same project reads as a sibling of the first. Where nothing matches, the project is named
from the repository and the title from the work itself. There is no naming prompt, no
alias list to maintain: your Task labels
are the vocabulary, read each time.

The title is what the work is about, never only the workflow that does it: two `plan`
runs with different goals are two differently named tasks. The namer is shown the most
descriptive input the start was given — whatever it is called, and wherever the caller put
it — and the `--goal` it was started with. A plan handed over by its directory is read for
its spec's first heading, so `implement` on a plan is named for what the plan builds,
not "Implement plan". An answer that says nothing a different task of the same workflow
would not also say — "Plan new work", "Implement plan" — is not taken; the work's own first
sentence, in a few words, is. A Schedule's run is named the same way, with the Schedule's
own name as its goal, and a child run that is work of its own is named from the input it
was launched with.

A title you give names the task as you wrote it: `collie run start --title`, or the
`title` of a start chat or an agent makes for you. A title that says nothing — "Plan new
work" — is not taken over the work's own words.

Those labels are data. They go to the namer as a list of what things are called, under a
prompt that says so, and what comes back is two short strings that can only become a
label — never a path, an agent name or a command.

A name is decided once, when the task is made. Continuing a task never renames it, and
neither does a replayed start. **Rename anything and Collie leaves it alone from then
on**: once a Task's label is not one Collie wrote, Collie stops writing it through every
later update and continuation. The one
exception is a name that said only the workflow — "Plan new work", "Implement plan" — given
before names had to say what the work is: when the host starts, each such task still
carrying the label Collie wrote is renamed for its first run's work on the board. Its
branch, checkout and runs are left as they are.

Where the namer cannot be asked — no core session to account the call against, or no
`claude` that takes the flags the isolation depends on — the task is still named, from
your live prefix and the first sentence of the work. Starting work never waits on a name.

## What a run does to your repository

A run that changes code never works in the checkout you started it from. `implement` — and
`plan` or `architecture` once you let them chain into it — resolves the branch it is about
to build and gets a **worktree** of its own on that branch. Two runs can therefore build
two branches at once without sharing a working tree, an index, or a stash stack.

The run's agents start in that checkout and stay grouped under its Task. A `plan` and the
`implement` it chains into are one Task, with the implementation on its own worktree. The
worktree is cut from the checkout the run starts from, so starting one from a directory
that is not a git checkout — a folder of repositories, say — is refused, naming that
directory, before anything is made; `COLLIE_CWD` or
`--input workspace=/path/to/checkout` names the right one. Collie creates worktrees
through git.

Which branch it is:

- work described in words, a plan directory or a Linear issue → a new branch
  `<your login>/<the task>`, cut from `origin/HEAD`. The login is the checkout's forge's:
  on GitLab `GITLAB_USER_LOGIN`, or whoever `glab` is logged in as; on GitHub
  `GITHUB_ACTOR`, or whoever `gh` is logged in as. A run with neither does not start, and
  says which CLI to log in with and which variable to set;
- a fix round on a review → the branch that was reviewed (a merge request's source branch,
  the head of a `branch:a...b` diff, or the branch the reviewed tree was on), so a merge
  request is updated rather than replaced;
- `collie run start implement --input branch=<name>` → that branch, whatever the above
  would have said.

The checkout lives under Collie's own worktree directory — `~/.collie/worktrees/<repo>/<branch>`,
or under the directory `collie settings set worktrees_directory <dir>` names on that
Machine; the run's log says which one it got. A checkout made before, such as one herdr
made under `~/.herdr/worktrees`, stays where it is and is still found. A branch with a `/` in it nests, so `feature/foo` gets
`…/<repo>/feature/foo`, apart from a branch actually called `feature-foo`. A branch that
this repository's `git worktree list` already has a checkout of is given that one — git
allows no second worktree on a checked-out branch, and a fix round has to land where the
reviewed work already is. Otherwise the run gets a fresh checkout in the first free one of
`…/<repo>/<branch>`, `…/<repo>/<branch>-2` and `…/<repo>/<branch>-3`. A path that holds
anything else — another clone's checkout of a repository with the same name, a plain
directory, or this repository's checkout of another branch — is left as it is and passed
over, and the run's log says whose it is (ADR-draft-an-occupied-branch-checkout-path-is-passed-over).
When all three are held, the run does not start, and its refusal names each path, what
holds it, and asks you to free one and retry; a refused attempt leaves no new branch
behind. Where the run cannot be given a worktree, it
does not start and says which branch it could not be given one for, in git's own words:
working in the directory you started it from is what two runs sharing a checkout — and a
stash stack — looks like, which is the thing this exists to prevent.

A project names the command that brings a checkout's installed dependencies to its
lockfile in `.collie/dependencies.json`, in the same shape as a Measurement's `prepare`:
`{ "executable": "bun", "argv": ["install", "--frozen-lockfile"] }`. Collie runs it in
every checkout it places for a run — cut, reused, taken over or a roaming one — reading the
file from that checkout's own tree, since that head's lockfile is the one to satisfy, and
the run's log says which command it ran. A command that fails refuses the start with the
command and what it printed, and a file that does not decode refuses it naming the file.
A project without the file is placed exactly as before, and its agents install what they
need themselves.

### A run that roams across branches

`renovate` changes the repository too, but it does not build one branch — it moves across
every Renovate Bot branch it merges. So it gets a checkout of its own that is **detached**
at the repository's default branch as the remote has it, at
`~/.collie/worktrees/<repo>/roaming`, and no branch is created or claimed for the run.
Where the repository has an `origin` that will not fetch, the start is refused rather
than cut from a stale base.
That is the first of three, `roaming`, `roaming-2` and `roaming-3`. One an ended run left
uncommitted changes or commits on no branch or remote in, another clone's, or one no run
recorded, is left exactly as it is and passed over for the next, and the run's log names
each one passed over and why. A run of the repository that has not ended, stopped and
waiting ones included, refuses the start instead, and so do three passed over, naming
each.
There is no `--input branch=` for it, and nothing it does binds a branch to its worktree:
it fetches and checks out each Renovate branch inside that one checkout and pushes with an
explicit refspec, so a Renovate branch that already has a checkout of yours is left where
it is and reported, never taken over.

`--input repository=<path>` says which local checkout to cut that worktree from; without it, the
one the run was started in. A GitLab or GitHub repository URL instead is cloned through its
forge once, into Collie's state directory — with `glab`'s token for a GitLab one, and `gh
repo clone` for a GitHub one — and the worktree is cut from that clone. A URL on neither
forge is refused, naming its host. Two renovate runs on two repositories get two
checkouts, one per repository. A second one on the _same_ repository is refused rather
than handed the first's working tree while the first may still go on — running, waiting,
or stopped, since a resume picks a stopped run up again. So are two repositories that
share a name — the path is `<repo>` as the directory is called, so two `api`s want the
same one — and so is anything else in the way, rather than being built over.

A run whose workflow has ended — failed or finished — does not keep the path from the next
renovation of its repository. The new run takes the checkout over when git still lists it
as one of that repository's, it is the very checkout the ended run made — not one made at
the same path since, which is someone else's — no other run that may go on works in it —
recorded it or not, a run started inside it, or through a link to it, counts — no agent in
core terminal is working inside it, from its initial or foreground directory (a core that
will not list its terminals cannot say, so that is a refusal too), and it holds nothing
to lose: no uncommitted or untracked change, no ignored file the default branch would
overwrite, and no commit that only its detached `HEAD` reaches once the fetch is done (a
branch checked out in it keeps its commits as a branch). The ended runs' agents are closed
first, as a stop closes them, and the tree is checked again after; then it is moved,
detached, to the default branch as just fetched, and the log says whose it was. It is
recorded as the new run's before the lock on its path is let go, so a start right behind
it finds it taken. Anything less is a refusal naming what keeps it, and nothing is removed
or forced.

A refusal says only what is known: which repository git says owns the path, which run
recorded it where a run record proves one did, and why that run keeps it. Nothing is
guessed, and neither the checkout nor either repository is touched. Looking and creating
happen under one lock keyed by that path, so two runs starting at the same moment cannot
both find it free. A resumed run reuses only the checkout it recorded itself, and never
claims a new one.

At the merge request step, the agent writes the description or update note to a file.
The host checks its public text and commit messages, then pushes and opens or updates
the branch's merge request through [`collie run publish`](cli.md#publish-a-runs-merge-request).
A refusal names what needs rewording before anything is pushed.
Earlier build and fix steps use the same command with `--push-only`, so their commit
messages are checked before review pushes too.

The worktree outlives the merge request: it is still there when the run ends, so you can
look at what it built. It is removed only once **settled** — the tree is clean, it holds
no commit that is not on the remote already, nothing is working in it or could be resumed
in it while its work has not landed — a Codex agent's server still running after core
stopped listing the agent counts as working in it — its merge request is merged or
closed on GitHub or GitLab (or a Disposition says what became of it, or its remote
branch is gone), and no Task still owes work on it. A squash merge counts: the head that
merged is on the remote. A
`renovate` checkout has no branch to ask either question about, so a clean one nothing is
working in is settled, and there is no branch to delete with it. Pruning is part of the
host's [cleanup](#cleanup) sweep, every ten minutes, whether or not a pane is open. The board says both what went and what is being held on to, with
the reason:

```
Worktrees
  ♻ removed add-a-picker · merged in !14
  kept fix-the-parser · 2 commit(s) on no remote
```

Nothing is ever removed with a force flag, and a checkout you made yourself is never
touched — only worktrees a run recorded as Collie's own are candidates. Collie removes
them with `git worktree remove` and then `git branch -d`, including historical worktrees
recorded as Herdr-managed. Its exact recorded agent terminals are ended first, only once
their work is Quiet; a replacement terminal is never closed by reusing its name. If
git refuses to drop a checkout, that refusal stands and the board says so in git's words;
if it drops the checkout but will not delete the branch, the board tells you which branch
is left.

## The Control Plane

**One board per Herd**, drawn by [Desktop](#collie-desktop) and printed as plain text by `collie board`
([ADR-0009](adr/0009-the-collie-tab-is-the-herds.md)). The host keeps one core terminal in the Herd's own directory, `collie-chat`, which holds [native chat](#talking-to-collie-about-a-herd); it starts it when it starts and once more, under the same name, whenever it ends. No workspace layout is needed.

When any Machine reports a broken or absent Connection, Desktop draws a persistent Connection alert
banner above every page, including an open Run record. Each row names the Connection, the affected
Machines, the cause and the fix, with an action that opens **Settings → Connections** focused on
that Connection; the **Settings** row in the sidebar is marked while alerts are active. Both go as
soon as every Machine's alert list is empty or the Machine is removed. `collie board` prints a
compact alert strip above the board with the same Connection, cause and fix.

One core session is one **Herd**, and one Herd has one board: two boards would be two
views disagreeing about the same Runs. There is no per-workspace board and no view to
switch to: one workspace's work is its own cards on this one, and the search is what narrows
to it. The host builds the board, and Desktop, chat and `collie --json board` all read what it serves
([ADR-0038](adr/0038-the-host-builds-and-serves-the-board.md)), so none of them can show a
card the others do not. Your work
stays in its recorded checkout, with its agents and hand-offs grouped under its Task.

Each card carries a strip of its Task's [**Flow**](../CONTEXT.md): the Steps its leading
Run has taken and expects, then its merge request's way to production, with each wait drawn
on the Step it holds up. `collie run show --json` and chat's `collie_run` carry the whole of it.

When a finished Run's pushed branch advances, its card shows the commit count, new head,
and the head it finished on. A failed record is marked stale; the Run still says failed.
A succeeded Run can show the same movement. Missing branches, unavailable history, and
force-pushed or divergent history are named without counting them as forward progress.
Chat, the CLI and Desktop read the same facts. The recovery offer
names where its [implement follow-up enters](workflows.md#implement); taking it reads the
branch and review evidence again. Sending a message to the old agent starts no follow-up.

It is a board, not an engine: it draws the Runs the host holds, the register of live agents
and the steering journals, so closing it loses nothing. The run
itself is executed by the host, which has no pane at all.

The Home has no checkout of its own, and a start from it never asks for one
([ADR-0033](adr/0033-a-run-started-from-the-home-is-placed-not-asked.md)). A workflow
whose launch Input is a goal — `plan`, `architecture` — starts at the
[Projects root](../CONTEXT.md), and its agent is told the root is not a repository and
that each ticket's `Repo:` is a path relative to it.

Any other workflow is **placed from your words** in one of the checkouts under the
Projects root. Collie looks for checkouts up to seven directories below the root; one deeper
is not found, and the refusal says so: clone it there, or set `projects.root` closer to it. A merge request or repository URL is matched to the checkout whose `origin`
or `upstream` remote is that project, with no model asked. Otherwise one small model call
(`haiku`, low effort, recorded in the Herd's `budget.jsonl` like task naming) is shown the
checkouts and your words and names one of them, several, or none. One checkout is shown as
**Starting in** that path — confirm to start there, or cancel — and the run records its
checkout as inferred. Several, none, or a model that could not answer offers **Plan it
instead**: a `plan` at the Projects root with your words as its goal. Where the run lands,
its Input follows: a repository Input is that checkout, a review target is inferred there
(or refused with the reason), and a work source keeps your words. A `renovate` URL that
matches a checkout runs there; one that matches none is cloned, as before.

It is a **board of Tasks, not a table of Runs**
([ADR-0013](adr/0013-the-board-is-cards-of-tasks.md)): one card per
[Task](../CONTEXT.md), whatever Runs that Task took. A header sentence, then six sections:
**Needs you**, **Ready to ship**, **Waiting on you**, **Working**, **Queued** (a Task queued
from one instruction before any Run exists), and **Finished**. A decision beats liveness, liveness beats history, and history is
split by whether the work **landed**. The order is the board model's own, and `collie board`
and chat's `collie_herd` list the sections the same way.

Desktop draws the same Tasks as the loop they go round, in four columns by the phase the
host serves: **Planning**, **Building**, **Review & test** and **Done**. Each column's head
counts its Tasks and, in amber, how many need you; inside it, Tasks that need you come
first, then the newest. A card that needs you wears an amber **Needs you** chip, and the
sidebar counts those per Project. Done is a quiet list, a line per Task with its Project's dot,
how it ended and when, under day headings, newest first: unseen Tasks' days come first, headed
**Unseen · Today** and so on, then the rest. A run of one name from one Project folds into a line
with its count, which opens to show them; an unseen fold says so and opening it acknowledges
nothing. **Archived Tasks** is at its foot. A Task from a
host that serves no phase is drawn in Building with no chip, its question still on its
card. The headline says `N need you · moving · plans ready to hand over · quiet`, leaving
out a clause that counts nothing. **Needs you only** dims every other card and leaves the
counts alone, **Following** is the same toggle as before, and the **Projects** menu scopes
the board as the sidebar does. On a narrow board the headline wraps and the filters wrap
below it. A window too narrow for the four columns scrolls them sideways, with **Back** and
**More columns**.

Every card reads the same way, top to bottom. The amber chip says `Needs you · Parked`,
`· Question`, `· Proposal`, `· Stalled` (an agent blocked in its pane), `· Blocked` or
`· Ready to ship`. Other cards show their state in grey. The Project's name and menu
sit beside the chip. Then the title, at most two lines. Then the question it
shows with its options as buttons, the recommended one starred with its reason under them,
and one press answers that question; with several open, **Answer N questions…** opens the
form for the rest, and with one, **Answer…** in the menu opens it to hold or steer; a question
with no options keeps **Answer…** on the card as its action. A proposal lists each action it would
carry out, `✓` where it is allowed now and `?` where it needs your yes, with **Review…**;
otherwise the sentence, at most two lines. Then the one action that moves the work, the only
filled button; everything else is in the menu — each merge request's Open (usable on a saved
card too), a confirmed Linear issue's link, **Open report**, and while a report is not ready
**Retry report preparation** and **Read recovery detail**. The foot has the Flow's pips and
words, the Machine only when it is not this computer, how long since the Task last changed
(`asked 18 min ago` while a question is open), and the merge request the latest Run carried
with `+N` for the others, wrapping onto a second line rather than cutting any of them; only a
long Machine name or a Flow label wider than the card is shortened, whole on hover. The branch, a drift note, the report's blocker, next action and
state, and the rest of the raw facts are in **Details**.

A **Queued** card is a Task with no Run yet: its name opens the Task's **Overview**, whose
goal is the instruction exactly as it was given, and **Start a Run…** offers the Workflows
its **Checkout** can start — `projects-root`
unless you name a path or a repository under the Projects root, and the list is read
for whichever checkout you name. A Workflow that asks for
Inputs has a field for each one, optional ones left out unless you set them, the instruction filling its goal, and **Start in Task**
gives the Task its first Run on them there. It offers nothing that needs a Run, and once
its Run starts it is an ordinary card.

A Task's record has a **Plan** of its own, kept as revisions beside its Activity. A revision
is an edit of the instruction, or a planner Run's output adopted as an immutable copy at the
revision it was read at; an edit is applied only to the revision its editor saw — an
older base is refused with the current revision, and the draft stays in the editor to
reconcile. **Overview** reads the objective and **Done when** from the current revision, and
two revisions can be compared to see what one added: the requirement, the ticket that proves
it and the reason recorded with it. An earlier revision's view is still its own tickets.
A Run in a Project is briefed with the Project's
[description](cli.md#projects), the human's own context, as it stood when the Run was admitted,
with who wrote it and when; it is context, not an instruction. When another Machine keeps
the Project, the briefing names that Machine and has the Run read it there with
`collie_project` instead. The briefing also lists the Project's [artefacts](cli.md#projects):
a link by its title, kind, revision and URL, and a file by the `collie_artefacts` call that
reads it and the path its retained copy is kept at; one removed is left out. A Project's chat
reads the description and its artefacts' titles and kinds whole on its first turn and
whenever either changes, and otherwise only the description's revision line.
Each Run keeps the revision and the briefing it was admitted with, so an amendment never
rewrites what a Run was asked to do; a Run still working is told of the amendment at its
next decision. **Activity** sits at the bottom of the record: comments, decisions,
challenges and their resolutions, with the Run starts and amendments, in order and with
their authors, paged as it grows.

**Ready to ship** holds work whose next shipping action has every gate satisfied at its
current head, on forge answers read within two merge-watch rounds. These Tasks also
carry the **Needs you** mark. Each counts once, even with several ready merge requests.
The card stays in Review & test and the **Needs you only** filter keeps it visible.

On a finished implement Run, **Release** merges, tags and deploys. **Merge** in the
menu merges and stops. A merge into a Shared branch offers **Merge** alone.
Taking either offer gives your first Go for the proved head. If the head moves or an
approval is withdrawn, that Go no longer holds. **Release set…** lists ready requests
whose offers support a set. Tick each head you approve, then choose **Release selected**.
That gives the first Go for each selected head. You can also take one request's offer
from the menu. A request that loses readiness loses its shipping actions.

The handoff mark clears while the Release Run works. An open Go for **Merge**,
**Stage** or **Deploy** needs you again and uses the existing answer buttons. The host checks
Merge and Stage from an MR against Ready to release, and Deploy against its recorded
stage proof for that head or tag. A stale answer, moved head or failed gate takes it out;
a Go that no longer holds appears in Needs you and says why. Merging or closing the
request removes its handoff. A Stage Run asks no Go.
Entering Ready to ship raises no notification. Cards here show the most recent change first.

**Needs you** is one card per Task that has stopped for you: an open decision you answer
on the card, or an agent waiting for you in its own pane — a harness dialog Collie cannot
answer, or a run that parked because its agent's pane would not take a prompt. The second kind has nothing to
answer under the card and says where to go instead (`Waiting for you in build-r7's pane.`);
Go to pane on the card gets you there. Either way the work has stopped, which is what the
section is for. The workflow of a Run that ended — stopped included — asks nothing: a question it was
stopped at comes back only if it is resumed, so it never keeps its Task here. Only an agent
you steered after its Run finished can still ask, and not once the Run is stopped, since a
stop closes its agents. **Working** is one card per Task something is
actually doing — a Run the host holds that has not settled, or an agent core still has: its name,
its project, one plain sentence about what is happening, one amber line when it has
drifted, the step glyphs, where it has got to, how many agents are on it and how long it
has been going. The sentence names the step the Run last launched an agent for, with its
round (`Fixing the review findings, round 1.`, `Building ticket 02.`). Silence past
`board_quiet_ms` reads `…but silent for 14 minutes` and moves nothing; a Run whose agent
core reports working, or whose check Collie is running, is never silent. Nor is a Run
**awaiting** something that comes without anyone repairing anything — CI finishing, a
teammate's approval, review threads resolved, its turn in a Helle claim's queue, production
carrying a deploy: it stays under Working and says what it waits for and on whom
(`Waiting for CI and a teammate's approval on group/app!345.`), with no notification and
nothing in News. An approval wait needs you only when the forge says you can approve.
Once such a wait outlasts its patience — 2 hours where nobody acts, 2 days
where a person does — it parks, and the card goes to Needs you. A parked card carries one
more line naming its [**Park cause**](../CONTEXT.md) and what that cause lets Collie do —
`Parked: ci-job-absent · Collie rechecks`,
`Parked: target-red · Collie rechecks` for a CI failure its target branch shares too,
or `· needs you` — and the record's **parked**
section adds why a person is needed; `collie run show` gives the same as `park` with its
`cause` and `kind`. A Release whose merge-request pipeline went red and whose CI fix round
could not move its head reads `Parked: ci-failed · Collie rechecks`. Collie rechecks the
forge's next head or pipeline and resumes it without a Heal; once its three tries are spent it
needs you, still without a Heal. A Run parked `herdr-unavailable` is rechecked by asking
core to list its agents, as a launch does, so it resumes only once a launch would start;
once its three tries are spent it needs you without a Heal too, since a Heal launches its
agent through core. A step prompt core kept refusing because its agent's terminal was still
starting, past ten minutes of retries, reads `Parked: agent-not-ready · Collie rechecks`: it
resumes once core lists its agents, sends the same prompt once more, and needs you without a
Heal after three tries. An agent core lost that exits within seconds each time Collie starts it
again is started at most three times; then its Run reads `Parked: relaunch-refused · needs you`,
naming the agent, and `collie run resume` starts it once more. Recheck parks stay quiet while Collie checks their facts and resumes
those whose cause clears. After three automatic tries for the same cause, another park
needs you and lists the tries. Before a park tells you it needs you, the host first starts
one **Heal**, a Run of the [`heal`](workflows.md#heal) workflow whose agent may only message
the parked Run's own agents and resume it. While it runs the line reads
`Parked: output-absent · being healed by run-1a2b3c4d` and nobody is notified; you hear once,
`run-healed` when it got the Run moving, or `needs-you` with its diagnosis, what it tried and
why a person is needed when it could not. A Run with a Decision, Hold or Stop, a cause only a
person can act on such as a missing login, a Heal's own park, and an implement Run on the
Slice path go to you at once.
`collie settings set recovery.heal false` sends every such park to you at once. A card keeps its latest two recovery actions, and the record's
**recovery** section keeps the latest 20, including after the Run moves on. In Desktop a
parked card's main button is the step the park leaves you: the Task's own offer, else
**Resume** for a park Collie rechecks, **Steer…** for one that asks its agent, and **Go to
pane** for one that needs you. Its record, headed by the park's cause (such as **Parked: no
progress**), lists **Already tried** (a Heal under way, then the
park's rechecks, resumes and Heals) above that button, shown only on the record of the Run that leads its Task, with the park line and the full
recovery folded under **What Collie recorded**. A park that needs
you is notified once per cause. You can turn automatic resume off with
`collie settings set recovery.resume false`; rechecks continue. See
[Stop and resume](cli.md#stop-and-resume) for the rechecks and their limits. A Run watching a
merge request for its author to change it (`Waiting for the author to change group/app!345.`)
has no patience to outlast: the author owes Collie nothing, so it never parks for waiting.
While Collie runs
one of the Run's checks itself, the sentence is about that check rather than the last step:
which check, which pass and why, how long it has run against the median of its last five
runs in this repository, and how many other checks this host is running —
`Running test where the branch left master, to see whether it failed before this Run, 12
min of a usual 20. 3 other checks are running.` With nothing to compare against it says
only how long; over the usual it says `longer than the usual 20`. The record, `collie_run`,
`collie_herd` and `collie run checks` say the same
([ADR-0042](adr/0042-a-check-collie-runs-is-seen-while-it-runs.md)). The check's output is
written to a log as it arrives: the record's Summary shows its last lines under the
sentence, and **Open check output** in the card's menu opens a pane in the Task's workspace
following it live (`collie run checks <run> --follow`) until the check ends. A finished Run is
**Reopened** when one of its agents took something you told it after the Run ended
([ADR-0041](adr/0041-a-finished-run-still-takes-steering.md)): while core says that agent
is working, its card is in Working with `Working on what you told builder: “merge and tag
it”.`; while it is blocked, the card is in Needs you naming its pane; once it is idle, the
card stands on its own facts again — Ready to ship, Waiting on you or Finished — and
chat is told once that it finished what it was told. Nothing records it: the delivery
ledger says what was sent and when, core says what the agent is doing, the step glyphs
still show the Workflow's steps as they ended, and `run show` still says `succeeded`. A
Run can be Reopened until a Stop ends its agents: [Cleanup](#cleanup) keeps them while
core cannot prove nobody is viewing or typing into them. **Waiting on you** is work that ended without landing, and that nobody has
asked you about: an implement that succeeded and whose merge request is open, a plan that
is ready to implement, a Run that failed, was stopped or was abandoned with a branch or a
merge request behind it and has neither been resumed nor disposed of. A Resume after an abandonment does not
erase that record: the Run's history keeps the line, and its merge request reads as it is
now — waiting on the author, working, or Ready to release — for as long as the watch that
Resume took up again is live, so a resumed Review is not shown as settled under an earlier
abandonment. It settles again only if it is abandoned again, or stops watching.
A Task stays here
while it owes a merge request, whatever an earlier Run of it carries: a `superseded` line
on a predecessor hands that Run's work to its successor, and a successor in the same Task
still owes the same merge request, so the card names it and what it lacks rather than
"Superseded by" its own Run. Finishing a Run (`then=finish`, the end menu's Finish, or
acknowledging its report) does not settle what it owes. An implement whose
merge request is open says what checked it, from Collie's own checks counted only at the
revision its branch is at now in its checkout (where that cannot be read, the newest
revision Collie checked): `cego/collie!65 is open, but lint failed at 1a2b3c4. Next: fix
lint, or tell builder to.`, or `cego/collie!65 is open; its checks have not been read.` Once the
forge's last answer is more than two merge-watch rounds old, the card adds when it was:
`GitLab last answered 11 minutes ago.`, and where the last ask failed, `GitLab could not be
read; it last answered 6 minutes ago.` A `merged` recorded by hand is outranked by the forge
reading the merge request open after it, and the card is owed again. Where
every gate holds on fresh evidence at its head, it is **Ready to release** and moves
to **Ready to ship** with the offer that ships it. Its sentence says: `Ready to
release: cego/collie#30 is open and its checks passed at 1a2b3c4. Next: Release, or tell
builder to.` The agent is named only while it is alive. A GitHub pull request reads as
`owner/repo#30`, a GitLab merge request as `group/project!42`. A Run that ended with
nothing to file — no branch, no merge request, no plan, no question — is finished, not
waiting: fifty such cards are not fifty obligations. Each card's first button is the one
action that ends its wait — Open MR (Open PR for a pull request), Resume, Mark superseded, or on a plan that is ready
the first offer its workflow declares, under the title it gave it (the shipped plan's is
**Implement now**, refused with how to build it for a plan that spans repositories; a plan
that declares none gets no button) — with Mark merged and Mark
abandoned beside it in the menu. Within Waiting on you, the newest ending is at the top, and
the host's header sentence counts only the week's endings. **Finished** is work that landed
— everything it owes is settled: each merge request merged on its forge, recorded merged,
abandoned, or superseded while closed or by a Run of another Task; a plan with a
disposition; or nothing to file at all. On Desktop it is a line in the Done column; once it
is older than its Done-days it is archived and opens from **Archived Tasks** at Done's foot,
read from each Machine's history rather than carding every Run Collie has ever kept.
The Done-days are **Days in Done** under Settings' Board (`board.done_days`): a whole number
of days, at least 1, and 1 by default. They count from when the Task's Runs last worked:
opening a record, or recording what became of the work, is not work, so a month-old Task
marked abandoned today is archived at once. Lowering the setting immediately
archives every Seen Finished Task older than the new limit. Unseen Tasks stay until you see
them. Raising the setting keeps Tasks still in Done for longer. Archived Tasks stay archived.
Only landed work is archived: a Task that still owes a merge request stays on the
board however old it is. A Task is archived once: the host does not work its
card out again until a steer to one of its agents, a resume, a Follow-up, or a new Run on its
branch or merge request puts it back on the board. A Run that asks a question (through the engine
or a harness), raises a proposal or escalation, or starts work again (launching an agent, entering
a step, starting a check, or an agent turning working or blocked) also unarchives its Task, so an
archive never hides open questions or active work. The forge is not polled about an archived
Task's merge request; when you open its detail and the read finds it reopened, the Task is
back on the board.
You can archive a Finished Task by hand before its Done-days pass, with `collie task archive
<task>` or by asking a chat, and bring it back with `collie task restore <task>`. Archive is
refused for a Task that still owes a merge request or has a Run going, asking or newly joined,
and the refusal names that merge request or Run, so it never hides open work; an Unseen Task can be
archived. A restored Task stays in Done its full Done-days from the restore. Only a Run's agent
is refused archiving a Task or a Project: it reads repositories and trackers, and an
instruction planted there must not take work out of your sight. A chat acting on your word
archives as you do, and anyone, a Run's agent included, can restore.
In Desktop, **Archive** in the menu of a Finished card whose Task landed and owes no open
merge request archives it now instead of after its Done-days, and its notice's **Undo**
restores it; a refusal is shown with the host's reason.
When a Task is archived, by its Done-days or by hand, its host records how it ended, from its
last card, as the first of these that holds: **Released**, a merge request it carries is in
production; **Merged**, one is merged or on stage, or a Run recorded it merged; **Superseded**
or **Abandoned**, what it owed was settled that way; **Stopped**, its leading Run was stopped
with nothing to land; **Finished**, anything else, such as a review, an investigation or a plan
with a disposition. So a Task whose merge request merged and whose last Run was stopped reads
Merged. A Task whose merge request merged into a branch other than the default branch, such as a
shared branch, records that branch with its Ending and reads **Merged into `feature/checkout-v2`**:
its work has not reached the default branch yet. A Task archived before that branch was recorded
reads plain Merged. Beside it go the leading merge request's short reference, such as `api!42`, and whether
its Done-days or a hand archived it. A restore keeps the record until the next archive replaces
it. A Task archived before Endings were recorded shows none, and none is guessed. The archive
can be searched: a word matches a Task's label, its merge request reference or its Ending, in
any case, across the Flock or within one Project, newest first a page at a time.
An **Unseen** card — a Run that ended by itself with a report and nothing to land, which
nobody has opened since — is listed first in Done
and counted with the rest, however old: it is not archived until it is seen. Its sentence states how the Run ended and then quotes the report as the Run's own:
`Completed. It reported: “two blockers remain”`. Opening its record, or its **Acknowledge**
button, records it seen once for the whole Flock, on every board and Desktop, and it takes its place
among the rest of Done.

Substantial agent findings and recovery diagnoses have **Open report** in the native
card's menu. It opens the complete retained Markdown while the card keeps a concise summary
and **Details** its blocker and next action. See [reading an agent's report](artefacts.md#reading-an-agents-report)
for preparation, helper ownership, retry, and exact revision receipts.

A Task whose Runs opened or were given several merge requests — a fan-out across
repositories, or a Follow-up Run that opened its own — names the latest on its card with `+N`
for the others and opens each from the card's menu; each has its own state, checks and head. Each is judged Ready to release at its own head, and the
Task is when any one of them is. It has landed only once each is settled, judged by itself,
and none of its Runs is still going. Its sentence says where each stands:
`1 of 3 merged; app!12 ready to release; api!7 waits on app!12.` A merge request waits on
another of the Task's when the forge says it targets that one's source branch. One closed
without merging that nobody has disposed of keeps the Task waiting on you, by name:
`web!8 closed without merging`. A Task with one merge request reads as it always has.

Collie learns a merge by itself, whether or not a pane is open: the host asks the merge
request's own forge, through that forge's adapter — GitLab with `glab`, GitHub with `gh` —
about each of a Task's merge requests every 5 minutes, whatever section its card is in and
whatever its Runs' Dispositions say, so a merge while a Run is busy or parked is noticed
too, and a closed one that is reopened is owed again; only one settled by `abandoned` is not
asked about — unless a Run is still watching it, because a Review Run's own watch is demand
of its own. That watch is a durable registration, so a Review keeps polling unattended
however its Task's board reads: with no record, panel or detail view open, and after a
restart, from the head it already saw. A held Run asks for nothing until its hold is
released, and a stopped one until it is resumed; both keep the registration, so a Resume
picks the same watch up rather than waiting to be read into life. A forge that cannot be read changes nothing the board says. One
that merged gets its `merged` disposition recorded as that forge's word and its card moves
to Finished. Each branch of a Task's Runs on which none recorded a merge request takes the
one opened from it, even where another Change run's is already recorded, whoever opened it — you on the forge, or a builder you told to in its pane — and
it is recorded as the newest Run on that branch's own, so the record, offers, Ready to
release and Cleanup all see it. The forge is the one the branch's checkout pushes to, and
it is asked about each branch at most once every 5 minutes. A merge request that merged or
closed before the Task's first Run began is an older branch's and is ignored; of several,
the newest is the Task's. A Review Run waiting on that merge request's watch is not stopped by the
merge: the wake it is owed ends its wait, and the Run carries on from there. A merge also settles the work on that merge request: what is
still going on it — running, waiting, parked or asking — and began before the forge says it
merged, is stopped by the host. That is the Run that opened it, any Run given it as its
target, such as its review or Release Run, and any Follow-up Run on its branch, and a Run
whose every child still going is among those, such as a plan waiting on its builder. A fan-out of Changes is not one of them, since a
Change of a later wave may not have started yet. A Run
working on another merge request, or on a Change that has none yet, keeps going.
Each carries `<label> merged` as the reason in its trail, and the card reads `Merged as cego/collie#114.`, never "Stopped by
you". A stop that did not take is asked again on the next round. A Run started after
the merge, such as a follow-up on the same branch, is left alone, and so is a child the
stopped Run started in a Task of its own, unless its work is that merge request too. One that was closed without merging only changes its card's sentence: closing
can mean superseded as easily as abandoned, and only you know which. The same answer
carries the forge's own checks — GitLab's head pipeline, GitHub's check rollup — and the
revision they ran at, which is the one Collie's own checks are counted at too: a failing
one names itself (`cego/collie#30 is open, but lint failed at 1a2b3c4.`), a pending one
reads `cego/collie#30 is open; its checks are still running.`, one read at the head where
the forge found no check reads `cego/collie#30 is open; nothing has checked it.`, and one
that passed there without Collie's own checks having run at that revision reads
`cego/collie#30 is open; its checks passed at 1a2b3c4, but Collie has not checked it
there.` A card says
`its checks have not been read` where no answer was read at the head at all — no `gh`, one
nobody logged in to, or an answer the forge bound to no revision, which proves nothing
about CI there. Ready to release needs
every check the card knows of to have passed: each of the Run's checks as its Intent has
them now, passed as the command each names, and the forge's pipeline at the merge
request's head. A merge request with no pipeline lacks nothing there; one whose pipeline
ran at another revision, or has not passed, does. It also needs what the forge would merge
on: the merge request is not a draft, no blocking review finding is unresolved — after a
last fix that stood without a review, the findings it left — and the forge says it can merge — GitLab's detailed merge status, GitHub's mergeable state. Otherwise the
card says the first thing missing: `cego/collie#30 is open and its checks passed at
1a2b3c4, but the forge says it cannot merge: conflicting.` No `gh`, or one nobody logged in to, leaves
the card `its checks have not been read` and says nothing about why. A pull request's details —
title, state, author and assignees, branches, checks, approval, comments, head and
whether it moved since the review — show in the record and Desktop's record as a merge
request's do.

A merged one is followed as far as its deploys go, on either forge: its card says "On
stage." or "In production." once the newest successful deployment to that environment
carries its merge commit, and production is as far as it is asked about. On GitLab that is
an environment's tier, `staging` or `production`, and GitLab's merge-base. On GitHub it is
the repository's deployments: production is a deployment marked as production or an
environment named `production` or `prod`, staging one named `staging` or `stage`, and
"carries" is GitHub's compare saying `identical` or `ahead`. A newer deployment that failed
is not what is live. A repository with no such environment, or a forge that does not
answer, leaves the card at "Merged."

A checkout's forge is the forge of its `origin` remote's host, or `upstream`'s where it
has no `origin` (ADR-0050 D2): `github.com` is GitHub, and the Flock's `gitlab_host` or a
host whose name contains `gitlab` is GitLab. Another remote beside `origin` does not
count, so a GitHub checkout that also has an old GitLab remote is GitHub. A checkout on
any other host has no forge; generated branch naming and the merge request step both
refuse it and name the host.

`collie board` and chat open with a header sentence that counts the whole Herd.
In `3 tasks need you (1 ready to ship). 2 in Waiting on you. 4 working, 1 gone quiet.`
the three include the ready Task. Only the separate **Waiting on you** count is limited
to this week's endings. Desktop's board opens with its headline instead
(see above), amber while anything needs you, and its toolbar gives each Subscription's
busiest window in a few characters — `claude 31% · chatgpt 2%`, naming the model where a
model's own window is the busiest (`claude Opus out`) — amber from 70%, red from 85% and `out` once
one is Exhausted; see [Usage](#usage).

```
1 needs you · 2 others are moving          Needs you only   Following   All Projects ▾

PLANNING  0        BUILDING  2                REVIEW & TEST  1           DONE  1
Nothing is being   ┌──────────────────────┐   ┌──────────────────────┐   Release 0.119.0
planned.           │ Strapi prod seeder   │   │ Needs you            │   · Landed 5 Nov
                   │ Fixing the review    │   │ RUM sourcemap upload │
                   │ findings, round 2.   │   │ Waiting on your      │   ▸ Archived Tasks
                   └──────────────────────┘   │ answer about the cap.│
                   ┌──────────────────────┐   └──────────────────────┘
                   │ Docs run             │
                   │ Building, but silent │
                   │ for 3 hours.         │
                   └──────────────────────┘
```

A held Task carries one more line under its sentence — `⏸ Held until 14:00.`, on your own
clock rather than UTC — and the record says who held it and why. See [Hold and release](cli.md#hold-and-release).

**A decision is answered on its own card**, with nothing to select first. A question's
options are buttons, the first one filled; clicking one answers that question and no
other, so one replaced while you were reading it cannot be answered by mistake. A question
with no options has a field instead: click it, type, and Enter sends. What you have
half-typed stays in the tab, per question, until you send it — nothing reaches the run
directory until then. A proposal card lists every action it would carry out, `✓ allowed
now` where the target's own authority already covers it and `? needs your yes` where it
does not, with the proposal's id and hash beside **Confirm** — your yes is consent to that
payload, and nothing else on the card can give it. **Decline** declines it. Either way the
card stops needing you once the host says so, and the counts follow.

A Choice's options sit on its card, and one click answers it. Desktop holds an answer given
on a card for five seconds: the card says what you answered, with its own **Undo**, and the
answer is sent only when that window closes, so the host never gets an answer you took back.
Undo puts that question back as it was. An answer held while the Choice is answered
elsewhere is dropped. An answer still held when
Desktop quits is not sent, and the question stays open. The record's question form,
`collie run answer` and the chat send at once, and Release keeps its confirmation.

The sentence is the step's own words where its workflow gives it a `summary`
(the module says what it is doing), and the step kind's own verb where it does not. A
step id never reaches it.

Each state has its own glyph shape, so you can read the board in greyscale.
Done uses a disc with a tick, working a ring with a fixed arc, and needs you a diamond with "!".
Failed uses a disc with a cross, and ready to ship a disc with an up arrow.
Parked uses a rounded square with a pause, held a ring with a pause, and stopped a ring with a square.
Queued uses a clock, waiting an hourglass, and not started a plain ring.
A Step that never ran uses a struck-through ring. Quiet uses a dashed ring, and abandoned a door with an exit arrow.

A card's Flow strip announces each displayed glyph's state for a screen reader and counts any
folded Done Steps. Healthy states are grey. Colour is kept for what needs you.
On Desktop a card the host says needs you is washed amber, with an amber edge and its
**Needs you** chip; the others are drawn plain. A [plan that spans repositories](workflows.md#plans-that-span-repositories) is one
card, whose sentence names the wave and which repository is next.

**Click a card** and its whole record slides over the board — intent, the steps
with their durations, the agents, the branch and merge request, and the latest card. It closes from its own control. It is an overlay: the board behind it keeps every other card
where it was, so reading one Task never costs you the overview. Everything in it comes from
the host and follows the Run while the record is open, the log tail included; the merge
request is what the host's merge watch last read.

**The card's menu** lists the Task's actions, each with its own condition:

- **Open record**, **Go to pane** — always.
- **Steer…** and **Attach files…** — while something is still driving it.
- **Open merge request** — when there is one; with several, each is named for its merge request.
- **Copy its link…** — with several merge requests, asks which.
- **Its first offer** — a plan that is ready, by its title.
- **What it offers…** — always: the workflow's own offers, and each merge request's own too.
- **Resume run** — failed or stopped.
- **Follow-up run** — finished.
- **Hold run** — working, quiet or waiting on you; **Release hold** once held.
- **Stop run** — working, quiet or waiting on you.

Only what that Task can be asked for is listed: an item that would come back "this run has
already finished" is not offered at all. Nothing is offered on one board and withheld on
another — there is one board and one set of actions on a card — and no terminal id is on
screen anywhere: a Task is its name, a workspace is its project, an agent is its role.

**Resume** succeeds when the host takes up suspended work or recovers the Run into the
engine. The old park note clears before Output arrives; a new park shows its current
reason. If the Run is already running, finished, failed, or still missing its module,
Collie shows the refusal. Desktop does not announce “Resumed” for that refusal.
See [Stop and resume](cli.md#stop-and-resume) for recovery and delivery reconciliation.

The record's header carries the same as buttons, without the one that opens what is already
open, and adds **Mark merged** and **Mark abandoned** once the work is over — recorded
[beside the run's status, never over it](cli.md#what-became-of-the-work), with its merge request
as the reference where the board knows one. A Task with several merge requests has one of
each per merge request, `Mark merged app!12`, and `Open MR app!12`, with no key of their
own. A finished delivery's card menu lists **Release** and **Stage** for each merge request,
on the Run that owns it: **Release app!12**, for example, in its **What it offers** group.
Offers held back for one shared reason read as one line; a lone one shows its reason.
**What it offers…** lists the same owning Runs' offers.
An offer that takes anything asks for it with a control drawn from what its workflow
declares: a checkbox or a Yes / No / Not set choice for a flag, a choice of the declared
values, a number, one item per line for a list, and the field's own description beside it.
An entry the field cannot take is refused at the field before anything is sent, and an
optional field left alone is not sent. What an offer's workflow sets for itself, or the
offer binds, is never asked for.
Its first button is about the first one waiting on you: one closed with nobody saying why,
then one ready to release. Nothing on the card acts on all of them at once. A Task with a
decision open shows **Answer above** instead, which closes the record to the card whose
buttons answer it.

**Steer…** opens the record with the keyboard in the field at its foot; type and send, and Collie answers with a proposal on that Task's card. The field is not there for a
run nothing is driving.

**Attach files…** asks which files to give the Run: paths separated by spaces, quoted as a
shell quotes them where a name has a space, and relative to the board's own directory.
They go to the agent whose step is active, else the builder, as a steer with no words of its own, the steer
`collie run steer --attach` makes: the host copies each into the Run's `attachments/`, the
agent is told each path, and every later step's prompt lists them. A Run with no live
agent left is told so, with the follow-up that would carry the files on instead.

Every action says what it did in one line at the foot of the board, which goes when you do
anything else.

`collie board` prints the same six sections as plain text, with the same sentence on every line.

```sh
collie --json board   # the same model, for an agent reading the CLI
```

### What a run's tab says

A run's tabs are named for the agent in each — `implementer`, `reviewer` — and carry no
state glyph. What a run is doing, and whether it is waiting on you, is its card on the
board; its agent list says what each agent is doing.

### Workflows, Settings and what came before

**Workflows** lists the Workflows and Personas Desktop reads from the Flock. Each Input row
shows its type, whether it is required, what infers it, and what values it allows. The JSON
Schema is one press deeper. You can filter the list by name and read a Workflow's Offers and
Connections. **Start a Run…** opens the start form, and Collie [places the Run in a Task](#tasks-one-record-per-piece-of-work).

**Settings** is the defaults and remembered values in `config.json`, and whether the harness is trusted here. The defaults are every setting
`src/settings.ts` lists — `proactive`, `models.<harness>` and `notifications.<kind>` among
them — and once a Desktop shares them with its Flock each says "shared with the Flock by" that Desktop's computer: an edit here then reaches every Machine.

**What came before** is the foot of the expanded Finished section. `older…` reads this
checkout's earlier finished runs — every session that ran here, which is where "review
!123 again next week" comes from once the original run is gone — and pages them in ten at
a time, as lines rather than cards: they are a record, not work in hand. Nothing of it is
read until the link is pressed.

### The record: Summary, Review, Plan, Cards, Log

Clicking a card opens that task's **record** over the right-hand side of the board — over
it, never instead of it, because reading one task must not cost the overview of every
other. Closing it puts it away. Under the name and the buttons are five tabs, and one
is showing at a time:

- **Summary** — what it is for and where it has got to: who started it ("Started from
  chat", "Started by schedule `nightly-review` for …", "Started by run-1 as review"), the
  intent (its goal, and each
  constraint marked `¬`), the files the Run was given, each with its size and its path
  in the Run's directory where its agents read it, the steps with a duration each, the live agents — each saying
  what it is doing right now, from the terminal title its harness publishes, so progress is
  visible without opening the pane — every agent the Run started under **ran on**, with the
  harness, model and effort each ran on (`build  claude/opus medium`) — the branch, and the
  merge request behind it: state,
  pipeline, approvals, unresolved threads, and what has moved since this review finished.
  The newest card is at the bottom.
- **Review** — the review the run wrote, readable without splitting a pane and running
  `less`. It is what the record is opened for.
- **Plan** — the plan it is building from: its own `plan/` where it wrote one, else the plan
  directory it was started from. Each ticket is listed by its first heading, with `✓` when
  every checkbox in it is checked. That is what lets the work be judged against its intent
  without leaving the tab.
- **Cards** — the evidence: every card Collie wrote for this run, the drift nobody has
  settled, and what each message sent to its agents actually reached.
- **Log** — the end of the run's `log.txt`: what the host saw of its work — drift found
  and cleared, corrections sent, verifications it ran, and how aligned the run finished.
  A run with nothing to say there says so, because its agents' panes are its record. It is
  read only while this tab is showing it, because a log can be any size.

The review and the plan's spec are capped and paged: `… truncated` says so, and the rest is read on request. They are markdown: headings, emphasis, lists, tables and fenced code are styled, and scripts and embedded content are dropped first, because what an agent writes is untrusted. The log is shown as plain text.

Desktop keeps the last records you opened, and one whose card you rest on, up to date in
the background, so opening one again shows it at once. A record whose Machine's connection
dropped says **Reconnecting** (or why its Machine is out of reach) with the time it was last
current, and offers no action until its Machine confirms it again.

The record scrolls with the wheel wherever the pointer is over it, and a new record — or a
new tab — starts at the top, because how far the last one had been scrolled says nothing
about this one.

At the bottom is one field: **say something about this run**. What you type there is a
[steer](steering.md) about that run and nothing else — it is written down, Collie is asked,
and what comes back is a proposal you confirm. The field is absent for a run that is
finished, failed or stopped: there is nothing left to say it to. What the send
actually reached shows up under **Cards**, as `→ implementer acknowledged`.

### Stopping, and stopping several

**Stop run** — from a card's menu or from the record — does not reach the host
straight away. The card says `■ stopping…`, the foot of the pane says `Stopped <name>` with
an **Undo** button, and only when five seconds have passed is anything sent. Nothing is
signalled and nothing is written in the meantime, so Undo takes back a decision rather than
racing one, and a run that ended by itself inside those five seconds is left alone — the
board says it finished on its own. Closing the record inside the grace is the same as undoing
it: nothing was sent.

**Shift-click** picks cards out. With two or more picked, a bar at the foot says
`N selected · stop all · clear`: `stop all` stops every one of them that has something to
stop, under the same grace and one toast for the lot. Picking is not opening — nothing is
asked for until you press something — and an ordinary click is about the one card you
clicked, so it drops the selection.

### What a card says

A card's header names what it is about: `slice · build · abc1234 · try-it` — the kind,
the piece of work, the revision it was written against, and how
[significant](steering.md) it is. Then what was asked for, what changed, and the evidence:

- **verifications** are what somebody actually ran, bound to that revision: `bun test pass`.
  A `fail` is in the accent colour; `unstable` and `stale` are dim and say which.
- **claims** are what an agent said about its own work, always prefixed `claimed:` and
  never among the verifications. A claim is not a pass, and it never reads as one.
- **missing** is what nobody checked. It is drawn even when it is empty — `missing: nothing
  was left unchecked` — because silently absent is exactly the reassurance a card exists to
  withhold.
- **look at** lines are copyable text, never something Collie will run for you.
- the **narrative** is last and dim, prefixed `Collie:`. It is prose a model wrote about its
  own work, and nothing about it changes a card's significance.

A card on the board says there is something here to see without your opening the record:
drift is one amber `↯` line in the task's own words, and a held task carries its `⏸` line
under the sentence. Nothing about any of this takes your focus — only a pending question
does that.

A report about a Run that had already finished when it was judged is shown as
`pending report (undelivered)`. It was never written to that Run's inbox: the Run is over,
and there is nothing there to act on it. A [follow-up run](workflows.md) is how you act on
one.

### Confirming a proposal on the board

There is no composer here and no mode to enter: talking to Collie is the chat beside this one. What the board is for is the other half — **confirming**. A **proposal** is drawn as
soon as it arrives: what Collie understood, and
every action it would take, each marked `allowed now` where that Run's own authority already
grants it or `needs your yes` where it does not, with the proposal's id and hash. **Confirm** carries it out and **Decline** declines it. Those are the only two things a proposal takes, so the consent it asks for cannot be used to stop a run instead. The yes names the id and the hash, so it is consent to that payload rather than to a
summary of it. `collie steer`, `collie confirm` and `collie decline` are the same thing on
the command line ([docs/cli.md](cli.md)). Nothing else can answer for you: chat may carry
out what you asked for, but no tool of its own confirms a proposal — a model cannot consent
to its own, however it asks.

### Questions

A question is answered on its own card, and what you send goes to the host, which holds
the run waiting on it. That is what makes it durable: closing Desktop, reopening it or
resuming the run later brings you the same question rather than losing it, and it is the
same question `collie run answer` and chat answer. A proposal is kept the same way, for
the same reason.

Questions appear on the board while you carry on. The board does not move an external
workspace or tab into focus.

What you have half-typed or half-chosen against a question is kept per run and per question
for as long as Desktop is open, so moving between waiting runs costs nobody their answer.
It is dropped when that question is answered or replaced by a new one, and never written to
a run directory: an unsent answer is yours, not the run's.

## Collie Desktop

**Desktop** is a desktop app, released for Linux (x64) and for Macs with Apple silicon, that shows the **Flock** — every Herd on every
Machine it reaches — on one board. It lives in `desktop/` and is one more front door over
the same board: it reads each host's stream and builds nothing of its own. The sections and
the header sentence are counted across the Flock. A card from a Machine other than
this computer names that Machine in its foot. An Unseen Task is listed first in Done; opening its
record tells its Machine it was seen, which clears it on every Desktop and board.

**Archived**, in the sidebar under the Projects, is where archived Tasks and Projects are kept;
nothing there is deleted. **Archived Tasks** at the foot of the board's Done column opens it on the
Project shown. Its **Tasks** list each archived Task, newest first, with its Project, how it
ended (Released, Merged, Merged into a shared branch's name such as `feature/checkout-v2`, Superseded, Abandoned, Stopped or Finished; one archived before Endings
were recorded says _not recorded_), its merge request, when it was archived, and whether it
went after its Done-days in Done or by hand. A search, sent when you press Enter, and a Project
chosen from the list, archived Projects included, go to every Machine, each asked for one page;
**Older** asks only the Machine whose next page could hold the next Task. A Machine that cannot
answer says so, with **Retry** for it alone. Pressing a Task opens its newest Run's record on
the Task's Overview, with that Run's Flow, plan, diff, review, evidence and log; Back, or
**Archived** in its breadcrumb, returns to the page as it was. An archived Task's record is
read-only in Desktop: it offers no steer, answer, review, offer, ship or stop, and a note above
its tabs says how it ended and when and how it was archived, with **Restore to Done**. A steer
from the CLI still reaches it and brings it back, as any finished Run takes steering
([ADR-0041](adr/0041-a-finished-run-still-takes-steering.md)). **Restore** puts a Task back in Done, and its notice's **Undo** archives
it again. Its **Projects** list each archived Project with its open Tasks and when it was
archived, **Open** to show it and **Restore**, with an **Undo**, to bring it back. The note at
the top names the Done-days and links to the setting.

The toolbar's bell lists the notifications Desktop posted since it started, newest first, with
a dot while one is unseen; opening it clears the dot. The list is kept only in memory, so a
restart empties it. **Choose what notifies** opens Settings at **Notifications**.

### Projects, Following and the archive

The sidebar has **Board** and **Unsorted**, then the **Projects** one Machine made and **Archived**, then **Flock** (Machines,
Schedules, Usage) and **Playbook** (Workflows, Guidance, Proposals, Artefacts); Settings stays at the
foot however long the list runs. In a window narrower than 1300 points the sidebar folds to
a rail of icons that keeps each entry's name and count; the toolbar's sidebar button unfolds
it, or folds it at any width. Pages use the width of their pane, and a paragraph stops at
about 76 characters. Choose a Project and the board shows only its
Tasks, and the sidebar keeps that Project's place, its Following and its chat as you left
them; **Board** is one press away and comes back to the whole Flock, and choosing the
Project again returns to what you had there. Choosing a Project or **Board** closes the record
that was open and gives its terminal back; its Run carries on.
**New Project**, in the toolbar beside the Following switch and on **Unsorted**, creates one on
this computer in one step. When this computer suggests a Project (below), it opens on the first
suggestion as one sentence and **Create Project**: "Create Content for the repo spilnu/content, its
backlog its issues. 1 unsorted Task moves in. Its description starts from README.md." Create
makes that Project from the suggestion, moves its Tasks in, starts its description from its
repository's `README.md`, and opens the new Project's page. **Change, or make a different
Project…** opens the fields behind the sentence, and the sentence follows them: **Name**;
**Repository**, picked from the checkouts under this computer's Projects root, or **Choose later**;
**Linear project**, a pasted URL; and **Description**, optional, filled from the chosen repository's
`README.md` and marked "from README.md" while it is that text. Choosing another repository reads
its `README.md` into Description and names the Project after it, keeping a name or description
you typed; it is then a Project of its own, and the suggestion's Tasks stay on Unsorted. Clearing a
suggestion's Linear project creates the Project with none, its backlog its repository's issues.
A description you edit is saved as yours, with no README source. With nothing suggested, the fields are open, with
a line saying there is nothing to suggest. If the host refuses, such as for a Linear project it
cannot find, the dialog stays open with its reason.

Each Project has a page, and its sidebar row opens it on its **Board** tab. Its header names
the Project and says what it is tied to: its repository and forge, where its backlog comes from
(its Linear project, its repository's issues, or nothing) and the Machine that keeps it. **Star**,
beside the name, moves it to the top of the list without changing what is filed into it. The
header's menu offers **Repository…**, which lists the checkouts under that Machine's Projects
root with a GitHub or GitLab origin, says which another Project already names, and sets the one
you choose, or **No repository** to clear it; **Link Linear…**, which takes a Linear project's
URL; the Linear project itself when one is linked; and **Archive**, which puts the Project away
with no question asked: its notice says its open Tasks stay on the board and keep running, and
its **Undo** restores it. The tabs are **Board**, the Project's Tasks and its chat; **About**,
below; **Backlog**, below; **Shared branches**, below; and **Guidance**, this Project's guidance alone, proposals first, the
tab counting those waiting for your answer. An archived Project's page is still read in full, but
offers only **Restore**: no star, repository, Linear link, description, new guidance or New Task
until it is back,
and a Repository… or Link Linear… dialog left open closes when the Project is archived. An archived Project is listed
apart, under **Archive**, until **Restore** brings it back — the same Project, with the same
Tasks and Runs. Archiving is not deleting: its Runs keep going, and anything waiting on you
stays in **Needs you** on the global board, so putting the Project away never hides a
question. Each Project's row carries the number of its Tasks that need you, counted once per
Task however many Runs or questions it has.
**Unsorted** lists, as cards, the Tasks of every Machine that belong to no Project, and its row
counts them. With none, it says every Task is filed and that new Tasks started outside a
Project land there, and offers **New Project**. A Task moves to a Project three ways:
**Move to Project…** in its card's menu; **Select for filing** on several cards, then **Move to
Project…** on the bar that counts them, which moves them together in one filing; or dragging its card onto a
Project in the sidebar, or onto **Unsorted** to take it out of its Project. Only those rows
take a card; an archived Project takes none until it is restored. The dialog lists the
Projects and **Unsorted**, and names a Machine only beside a Project whose name more than one
Machine uses.
**Select for filing** picks a Task even on a Machine that is away. The move files the picked Tasks with the Machine that owns each Task —
one send per Machine, so a Machine that cannot be reached is tried again with its own entries
alone once its board is live, and a send that landed is never repeated. Every entry names the
Project you chose by the Machine that owns it, so a Task on another Machine is filed into that
same Project, never into one that merely shares its name; when that Machine cannot be reached
nothing changes and the same filing can be tried again, offered as **Try again** rather than
a refusal, and the entries that did land are not moved again. **Unsorted** takes the picked Tasks
out of the Project they are in. Filing a Task into another Project moves it there with its Runs and its
questions, and the board it left no longer shows it. Two operators moving the same Task at once
cannot undo each other: the move names the membership it saw, and the one that is stale is
refused, its notice naming the Project, or Unsorted, the Task was moved to first.

### Suggested Projects

A Machine suggests a Project for unsorted Tasks that clearly belong together; `collie project
suggestions` and chat's board read list them. Nothing is made or moved until you accept one. A Task's repository is the
`origin` of the checkouts it worked in: its own and each of its Runs'. A repository is
suggested when its Tasks worked in a checkout under the [Projects root](../CONTEXT.md)
and no unarchived Project names it; it is called after the repository's last path segment,
`cego/payments` as **Payments**. When every Linear issue among those Tasks is in one Linear
project no Project links yet, the suggestion takes that project's name and links it. A
checkout counts by its working tree's real path, symlinks resolved, and a linked worktree by the
primary checkout Git names for it; a linked worktree whose primary keeps its Git metadata elsewhere
(`--separate-git-dir`) is not suggested and waits for a Move. An `origin` added
to it later is read once another Run is recorded there. A Task that worked in two repositories
is not suggested. Tasks with no repository under the root
that were taken in from Linear suggest their issues' Linear project, when no Project links it.
The list is worked out again when the Machine is told something, such as a Run placing a
checkout, never on a timer.

On Desktop each suggestion is a dashed row marked **suggested** under the Projects, and a
callout above the cards on **Unsorted**, saying where it comes from and how many Tasks would
move into it. Its row opens its page: where it comes from (the repository and its forge, found
under the Projects root on which Machine, and its Linear project), what creating it gives (its
own board, a place for its backlog and guidance), and **Would move in** with those Tasks'
cards. **Create and move** makes the Project and opens its page; a Task moved elsewhere
meanwhile is named in the notice and stays where it was moved. **Not now** dismisses the
suggestion and leaves its Tasks on Unsorted, where they wait for a Move. A Machine whose
Collie host is too old to suggest shows none.

Accepting a suggestion makes the Project and moves its Tasks in at once; a Task you moved
elsewhere in the meantime stays where you put it, and the answer says so. Dismissing one stops
it being suggested. Two accepts of one suggestion at once make one Project; the later is told
it is no longer suggested. While the setting is "ask me", only you accept or dismiss one, whether on
Desktop, at a terminal or in chat; an agent asking is told the setting asks you. Chat reads the
suggestions, with the keys its actions take, in its board read. An issue taken
in from Linear keeps its Linear project from then on, for suggestions; Tasks taken in earlier
are not read again.

The Suggested Projects setting, in Settings' Board group, has two choices. **Ask me**, the
default, leaves every suggestion waiting for you, as above. **Create them** has Collie create
each new suggestion itself, as the Actor `collie`, whenever the list is worked out again, and
move its Tasks in; the Project records it was made automatically. Choosing it while suggestions
wait creates them then, and any agent may then create or dismiss one too. Collie creates a
suggestion only once: never one that a Project, archived ones included, was created from or
names. So Undo sticks: archive the Project and move its Tasks back to Unsorted, and the archived
Project still names the repository, so the suggestion comes back for you to accept or dismiss
but Collie leaves it alone. The same holds once a Project made from a suggestion is given
another repository. The setting is shared by every paired Machine; the latest change wins.

On Desktop the setting is a two-choice control, **ask me** or **create them**. When a Machine
brings a Project Collie created, Desktop says so once in a toast: "Project "Content" created.
Suggested from its repo, and your setting says to create these. 2 Tasks moved in." with
**Undo**. At most three are up at once; the rest follow as those go. Desktop keeps which ones
it has drawn in its own settings file, so a restart does not say one again. Undo moves back to Unsorted only the Tasks Collie moved in that are still in the
Project, then archives it; a Task moved since stays where it is. The Project's page says
"Created by Collie from" its repository; one made from a suggestion by you or an agent names
who made it instead.

### A Project's shared branches

A Project with a repository can name **shared branches**: long-lived branches that several
Tasks' work gathers on before it reaches the default branch together, such as a redesign
that should ship as one. `collie project shared-branch <project> "Checkout v2"` names one,
and anyone may: you, chat or an agent. Collie pushes the default branch's head to
`feature/checkout-v2` (or to the branch `--branch` names) in the Project's repository; a
branch origin already has, such as one a team started by hand, is adopted as it stands and
nothing is pushed. The Project remembers each one, who named it and when. A Project with no
repository is told to set one first, and a name or branch the Project already shares is
refused.

`collie project shared-branches <project>` shows how each one stands against the default
branch, worked out when you ask: how many commits behind it is, with the newest ones, and
whether merging the default branch in would be clean or which files would conflict. It fetches
and tries the merge without touching any checkout, so your work in the repository is never
moved; a git older than 2.38 cannot try it and says so.

Desktop's **Shared branches** tab on the Project's page reads the same when it opens. Each
shared branch shows the Tasks merging into it, each linked with its state and merge request,
and how many are merged in; how far behind the default branch it is, with those commits and
what a trial merge found, and **Merge master in…**, which says it makes a merge commit and
never rebases or force-pushes before it starts `shared-branch` on the branch; and the final
merge request's checklist, with **Open the final merge request…**, which names what is not
ready yet and starts `shared-branch` with `final` until that merge request is open, and
**Open its Task** once its Task exists; a linked Task opens on its page, and **Back** returns
to the tab. Giving the Project another repository reads the tab again.
**New shared branch** asks only for the name; **Change…** shows the branch it makes,
`feature/<name>`, to change it. A Project with no repository is told to set one, and a Machine
whose host is too old to read shared branches says it needs an upgrade.

A Task's work goes to a shared branch when one of its Runs was started with `onto` naming it,
or when the forge reads its merge request as targeting it; the `onto` decides first, so a
Change stacked on another names the shared branch, not its blocker's branch. Its card then carries the branch
and the shared branch's name, while the merge request is open and once it merged; Desktop
reads a merged one as **Merged into** the branch: the work is Landed on the shared branch, and
reaches the default branch with the shared branch's final merge request. A Task's **Facts** in
Desktop say where it **Merges into**: the branch and its shared branch's name, or the default
branch. A Task merging into the default branch carries no target. Its merge request offers
**Merge** but not **Release** or **Stage**, which happen once, on the final merge request. A
follow-up that asks where its work merges draws **Merge into**: the default branch, then the
Task's Project's shared branches, with chosen the branch a follow-up naming none would merge
into: the Run's own target, which its merge request's target counts as, else the Task's, else the default branch.
Choosing the default branch names it, so that Run merges into it even on a Task that merges
into a shared branch.

The [`shared-branch`](workflows.md#shared-branch) Workflow keeps a shared branch current: it
merges the default branch in, has its builder finish any conflict, runs the Checks and pushes
without force. Started with `final`, it opens the shared branch's final merge request, which
you release, merge or stage from its Task as any other.

### A Project's backlog

A Project's backlog is read from what it is linked to, with no setting of its own: its Linear
project's open issues when it has one, else the open issues of its repository on GitHub or
GitLab, else nothing, with what to link. Desktop's Backlog tab, `collie project backlog` and
`collie_backlog` in chat show the same rows, each with the Task it was taken in as. Reading
takes nothing in. Linear is read with the Machine's own key (below), and a repository with the
Machine's `gh` or `glab` sign-in; a missing key or a forge that refuses says why and what to do.

Each Linear issue whose Task this Machine holds also says whether its work is finished, and
why not. It is finished when the Task has at least one merge request that is not closed
unmerged, every such merge request is in production, and none of the Task's Runs is going.
Production is asked of the forge each time the backlog is read, never on a clock: a merge
request already recorded in production counts as it is, and a merged one is in production
once the forge's production environment carries its merged commit. A repository with no
production environment counts a release tag that contains the merge instead: GitHub's latest
published release, or on GitLab any tag on the commit. A production environment that does not
carry the merge always waits, whatever the tags say. With neither an environment nor a tag the
issue is left unjudged ("No production environment and no release tag"). A forge that cannot
be read leaves it unjudged with the forge's reason, and an issue whose Task another Machine
holds is not judged here ("Its Task is on <Machine>"). Nothing is moved in Linear by reading.

When a read of the backlog's first page finds finished issues, the host suggests moving them:
one Proposal for the Project, one `linear_complete` per issue, to the issue's team's completed
state of lowest position, read from Linear and never assumed to be "Done". The backlog answer
carries it as `suggestion`: its id, hash, the state's name and the issues. Only a human's yes
moves them, and it never expires: Desktop, `collie confirm <id> --hash <hash>` at a terminal,
or chat carrying your words. An agent's yes is refused, since it waits for the operator. On the
yes each issue is read again: one Linear already completed or canceled, or that someone moved
out of the state it was suggested from, is skipped and named; the rest are moved and read back.
When the finished set changes, the host records a new suggestion and declines the old one
itself; an issue the forge could not be read for this time does not change it. You may leave issues out of the yes (`--skip` on
`collie confirm`, an unticked issue in Desktop): those stay as they are, and are suggested
again only when another issue is finished. After a yes, an issue whose move failed, or that
was skipped because it had moved, is suggested again on the next read. Declining it yourself
is Not now: the backlog answers it with `putOff`, and nothing is suggested again until another
issue is finished. Moving needs the Machine's Linear key to have
write access; a key without it fails the move with Linear's message and "give this Machine's
Linear key write access".

A move can be undone. The backlog answer's `moved` names the issues of the newest yes, and
Undo (`linear_move_back` with the issue, from Desktop, `collie act` at a terminal, or chat
carrying your words) moves each back to the state it was suggested from. It is refused, and
Linear is not written, when the issue is no longer in the state Collie set, since someone has
changed it since, and the refusal names the state it is in now. An issue is moved back once:
after that `moved` says it can no longer be, and Collie does not suggest it again, since you have
said it is not done; you move it in Linear yourself when it is. Like the yes, only a human may undo: an agent's
`linear_move_back` is refused with the reason.

Desktop's **Backlog** tab is read from the Project's Machine when it opens. Its title names the
source, such as "Linear · Payments v2" or "GitHub issues · github.com/cego/payments", with
**Refresh**, which reads it again, and **Link a Linear project** while the backlog comes from the
repository's issues. The table lists each open issue's **Issue**, **Title**, **State** and
**Task**: the Task it was taken in as on this Machine, which opens on a press, or "None yet" with
**New Task**, which takes the issue in as a Task of the Project (`linear_intake` for Linear,
`issue_intake` for an issue) and then shows the Task the host made. Scrolling to the end of a
long Linear backlog reads its next page; one that fails says why, with **Try again**. A
Refresh that fails says why and keeps the last read on screen as stale. A backlog that cannot be
read says why and the fix, a Linear one with **Sign in to Linear**, which opens Settings'
Connections; a Project with neither a Linear project nor a repository offers **Repository…** and
**Link Linear…**; and an archived Project's backlog offers no New Task. A Machine whose Collie host is
too old to read backlogs says "Upgrade this Machine's Collie host to see its backlog".

Each Linear issue whose Task this Machine holds also says whether its work is finished, and
why not. It is finished when the Task has at least one merge request that is not closed
unmerged, every such merge request is in production, and none of the Task's Runs is going.
Production is asked of the forge each time the backlog is read, never on a clock: a merge
request already recorded in production counts as it is, and a merged one is in production
once the forge's production environment carries its merged commit. A repository with no
production environment counts a release tag that contains the merge instead: GitHub's latest
published release, or on GitLab any tag on the commit. A production environment that does not
carry the merge always waits, whatever the tags say. With neither an environment nor a tag the
issue is unjudged ("No production environment and no release tag"). A forge that cannot be read
leaves it unjudged with the forge's reason, and an issue whose Task another Machine
holds is not judged here ("Its Task is on <Machine>"). Nothing is moved in Linear by reading.

When a read of the backlog's first page finds finished issues, the host suggests moving them:
one Proposal for the Project, one `linear_complete` per issue, to the issue's team's completed
state of lowest position, read from Linear and never assumed to be "Done". The backlog answer
carries it as `suggestion`: its id, hash, the state's name, the issues and `states`, the state
each issue moves to, which differs by issue when the Project's issues are in teams whose
completed states differ. Only a human's yes
moves them, and it never expires: Desktop, `collie confirm <id> --hash <hash>` at a terminal,
or chat carrying your words. An agent's yes is refused, since it waits for the operator. On the
yes each issue is read again: one Linear already completed or canceled, or that someone moved
out of the state it was suggested from, is skipped and named; the rest are moved and read back.
When the finished set changes, the host records a new suggestion and declines the old one
itself; an issue the forge could not be read for this time does not change it, unless what was read
says it waits. You may leave issues out of the yes (`--skip` on
`collie confirm`, an unticked issue in Desktop): those stay as they are, and are suggested
again only when another issue is finished. After a yes, an issue whose move failed, or that
was skipped because it had moved, is suggested again on the next read. Declining it yourself
is Not now: the backlog answers it with `putOff`, and nothing is suggested again until another
issue is finished. Your later yes to the suggestion you put off still moves it, while it is the
Project's latest; once another issue is finished it is replaced, and the yes is refused. An
issue of a put-off suggestion that is no longer finished (its Task has a Run going again, or a
merge request stopped counting, even while its forge cannot be read) is marked `stale` in it, and Desktop leaves it unticked; the
suggestion and your Not now are kept, and the issue's return is not counted as another issue
finished. A suggestion kept because the forge could not be read for one of its issues marks
another that is known to wait `stale` the same way. A suggestion names each issue by its
identifier in Linear now, so one that moved team shows its new one, while the Proposal, its hash
and its indices stay as they were. Before any yes moves anything, the host reads the issues it would move from Linear again, in one
read, and refuses the yes, moving nothing, if one has left the Project, cannot be read, or has a
fact that says it waits: no merge request, one still open, one waiting for production, neither a
production environment nor a release tag, or a Run of its Task going. A forge that cannot be read
does not refuse it by itself, though the backlog shows that issue unjudged with the forge's reason. Once
you have said yes, a repeated yes or Not now is refused as already confirmed, before anything
is read again. Moving needs the Machine's Linear key to have
write access; a key without it fails the move with Linear's message and "give this Machine's
Linear key write access".

A move can be undone. The backlog answer's `moved` names the issues of the newest yes, each with
the state it was moved to, and
Undo (`linear_move_back` with the issue, from Desktop, `collie act` at a terminal, or chat
carrying your words) moves each back to the state it was suggested from. It is refused, and
Linear is not written, when the issue is no longer in the state Collie set, since someone has
changed it since, and the refusal names the state it is in now. An issue is moved back once:
after that `moved` says it can no longer be, and Collie does not suggest it again, since you have
said it is not done; you move it in Linear yourself when it is. Like the yes, only a human may undo: an agent's
`linear_move_back` is refused with the reason.

On Desktop's **Backlog** tab the suggestion is the Done row above the table: "3 issues look
finished. Move them to Done in Linear?", naming the team's state, with each issue ticked, its
title and its evidence ("Merge request merged", "In production" or "Released in <tag>", "No Run
going"), and a line naming the merged issues still waiting for production. A suggestion kept
while the forge cannot be read shows that issue's reason in place of the production evidence.
Issues bound for different states are named with theirs: "Move PAY-1 to Done; OPS-2 to Shipped
in Linear?", with **Move 1 to Done, 1 to Shipped**. Untick an issue to
leave it as it is: the row counts what is left out ("1 left as it is") and **Move 2 to Done**
moves only the ticked ones, and is disabled with none ticked. **Not now** declines it; the row
then reads "3 issues look finished. You said not now." with **Show the suggestion**, which draws
the issues again with their ticks and **Move**, sending nothing; that Move says yes to the
suggestion you put off. A move Linear did not carry out, or an issue skipped
because it had moved, is shown with its reason; an issue you left out is not. For a day after a
move the tab shows a receipt, "Moved 2 issues to Done in Linear 3 hours ago: PAY-1, PAY-2", with
**Undo**, which moves back each issue that still can be and names those that no longer can; each
issue Linear refuses to move back is shown with its own reason, named by the issue. An archived Project shows the
row and the receipt but offers no Move, Not now or Undo. Each judged row of the table
says its why, such as "Merged, waits for production", where New Task would be, beside its Task
link. A Machine whose Collie host does not judge finished issues draws none of this.

`collie task intake-issue --issue '#12' --project <id>`, or `issue_intake` in chat, takes a
repository's issue in as a Task of the Project, as `linear_intake` does for Linear. The same
issue again opens its Task on this Machine unless `--distinct`; unlike Linear, Machines do not
agree among themselves on a forge issue's Task.

### A Project's About page

**About**, a tab of a Project's page, is what the Project is, in your words: its
[description](cli.md#projects), drawn as the Flock chat draws markdown, with who last changed
it and when. The Project Manager and every Run started in the Project read it, and the page
says so. A description of more than 22 blocks — a heading, a paragraph and each item of a list
count as one each — shows its first 13 and **Show all — N more lines**; **Show less** folds it
again. Nothing is ever hidden for good.

When a Project has no description, About offers to start one from what its host can read,
beside **Write a description**: **Use the Linear project's description** when the Project is
linked to a Linear project, which takes that project's overview, or its one-line summary
when the overview is empty, read with the host's own Linear key; and **Use README.md from
<repo>**, which takes `README.md` from the checkout of the Project's repository under the
[Projects root](../CONTEXT.md) on its host, whichever checkout its Runs worked in. A Project
that names no repository, or whose repository has no checkout there, has no README offer and
says why. New Project offers the chosen repository's `README.md` the same way before the
Project exists, and a Project created with that description keeps its source and author, as
a save from About does. A source that cannot be read is listed with
why, such as no Linear key on the Machine, a key for another workspace, a Linear project that
is gone, or no `README.md` in the checkout. The editor's footer offers the same while you
write. Taking one fills the editor and says "Filled from <source>. Nothing is saved until you
save."; reading the sources and filling the editor write nothing. A save from a source names
it, and a tag such as "from README.md" stands beside the author line until the next save,
which drops it. An agent reads the same sources with `collie_project` and `"sources": true`.

**Edit**, or **Write a description** when there is none, opens the text in place, with
**Write** and **Preview**. **Ctrl+Enter** or **Save** saves it, and **Cancel** discards it and
sends nothing. A save names the revision the editor opened on, so a save made after someone
else changed the description is refused. Your text stays in the editor, and the page names who
changed it and when; saving again writes over their change.

When the Project chat proposes a change, About shows it above the description as the lines it
removes and adds, with its reason. **Accept** takes it as proposed, **Edit first…** opens the
editor on the proposed text and saving accepts it in your words, and **Dismiss** declines it.
The proposal itself never changes the description. A proposal made against an older revision
is refused when you accept it. If you had edited it first, your words stay in the editor, and
saving again writes them as the description; the proposal stays open until you answer it.
If the proposal was answered elsewhere while you edited it, your words stay in the editor to
copy, and it no longer offers to save them.
A proposal's lines are compared one by one up to a size; a larger rewrite is shown as all its
old lines removed and all its new ones added.

An archived Project's About is read-only: the description is still shown, with no Edit and no
answers to a proposal, even when the Project is archived while About is open, whether the host's
read or the board says so first; an unsaved edit
waits there and comes back when the Project is restored. A Machine whose Collie host does not keep descriptions says
"Upgrade this Machine's Collie host to use About" instead of an empty page; one that cannot be
reached says why instead.

Below the description, About lists what is attached to the Project, when its host keeps a
Project's artefacts: each with its title, kind and when it was last seen to change, a dot when
the revision is one you have not seen, and "attached by <agent>" when an agent attached it
rather than you. Runs started in this Project get these as inputs. Drop a file on the list, paste
a link into **Paste a link to attach**, or use **Attach…** for a link or a path on the Project's
Machine with a title of its own. A dropped file is placed on the Project's Machine first when
that is another computer. Opening a file shows its retained copy in the page and marks that
revision seen once it is drawn; opening a link hands it to the browser and marks nothing. Each
row's **⋯** offers **Open**, **Copy a reference for the description**, and **Remove from the
Project**. Removing deletes neither the file nor the page, and its notice offers **Undo**, which
attaches it again. A reference is a Markdown link to `artefact:<id>`: in the description it is a button
that opens the artefact, and once the artefact is removed it is drawn as its words, marked
"(no longer attached)". The Project Manager may attach one too, and its row says so; only you
remove one. An archived Project's list is read-only. A host that does not keep
a Project's artefacts shows no list.

### A Project's Project Manager tab

While a Project's host serves its Manager's face (see [Project Managers](#project-managers)),
the Project's page has a **Project Manager** tab. A host that serves no face, or refuses the
`manager` call, draws no tab, and the page stays as it was. When the face goes while the tab
is open, the page goes back to the Project's board and the terminal is let go. Opening the tab sends
`manager_open` and draws the Manager's core terminal, framed "Project Manager" with its
status, harness · model · effort and Machine, as Go to pane draws a Run's agent.

Above the state strip, choose the Manager's **harness**, **model** and **effort** from
the same dropdowns as Flock chat. The options come from the Project's Machine. A disabled
harness says why it is unavailable. You can also type a model ID. Effort is disabled when
the model lists no levels. While a fallback runs, the dropdowns show the first choice in
the Project's agent chain and the terminal frame shows what is running.

Each change saves immediately for this Project through `manager_set`. The dropdowns wait
for the host to report the saved choice before you can pick again. If that read fails,
**Retry reading Manager** fetches the choice without repeating the save. Changing harness clears
the model and effort overrides. Changing model clears the effort override if the new model
doesn't list that level. Choose **Default** for effort to inherit the Flock's `manager.effort`.
A live Manager rotates to the new settings. The header says "Your default" while the
Project follows the Flock, or "Overridden for this Project" with **Back to default** to
restore all three Flock settings, including fallbacks.

Above the terminal a strip says its state (Asleep, Woken, Working or Waiting on you), what
woke it and how long ago, or "Paused" while it is paused. A News wake names the newest urgent
item it carried (the newest item when none was urgent), that item's Task and how many more it
carried, such as "a pending Choice on Refunds and 1 more", where the `manager` call names
them; a message, check-in, resume or rotation is named as that even when it carried News, a
turn wake that carried only a rotation held through the turn (Rotate now or a size rotation) is
named as that rotation, here and in News & wakes, and News left uncarried is not counted. In
News & wakes, any other wake that rotated keeps its cause with the rotation beside it, such as
"by its resume, rotated (asked)". The strip also says today's turns, its cache ("warm, cools in N min" for 5 minutes
after its last turn ended, then cold) and its context. **Wake now** sends `manager_tell`, and
**Pause** and **Resume** send `manager_set`; what the host says of an action, a refusal
included, shows on the tab. While the Manager is stopped by its usage limit, the strip and rail
show **Out of usage** with any return time the host knows. While the Manager runs on a fallback,
a notice says what it moved to and why, such as "Moved to Codex · gpt-6.2-sol: Claude usage ran
out". The tab reads the `manager` call again after each of its actions and each change to the
face (including its log marker), and a failed read is shown there and read again rather than
hiding the tab. A rotation attaches the new terminal, even under the same name. Files pasted or
dropped on its terminal are placed on the Project's Machine.

Beside the terminal, up to five tabs (**Log** and **Grants** are hidden when the Project's host
does not serve those fields):

- **Handover**: what the Manager owes and waits on, as `collie_handover` reports it.
- **Log**: acts the Manager carried out and Escalations it raised, newest first, with state,
  title, time, reasoning ("No reason given" when absent), grant, evidence chips and receipt.
  Entries naming a Task offer **Open the Task**. Undoable entries offer their stored inverse
  through `manager_undo`; undone entries show **Undone by you**; acts with no inverse show
  **Cannot be undone: it already happened**. Open Escalations show their guided options in place,
  answered Escalations show the chosen option and any words on the same entry, and **Load older**
  pages further back.
- **News & wakes**: each recent wake with what it carried, what is held for the next one, the
  wake policy as the host applies it (urgent News waits for a working Manager's turn to end,
  routine News goes only while its cache is warm, or always waits under "Routine at the next
  wake", and a paused Manager takes no wakes), quiet hours, and the routine and check-in choices, each saved with
  `manager_set`.
- **Grants**: five two-way switches (**On its own** / **Ask me**) for **Start work**, **Follow
  up**, **Heal stuck Runs**, **Answer Run questions** and **Keep going past usage limits**, each
  saved for this Project through `manager_set`. Below them, **Always yours** lists the locked
  acts (**Merge into the default branch**, **Release**, **Stage** and **Archive a Project**) with
  no switch.
- **Agent** shows the agent chain. Only fallbacks are editable here. Edit the comma-separated
  list and choose **Override** to save it for this Project. An empty list turns off fallbacks.
  The list follows the host until you edit it. Usage, with the running agent's subscription window
  as its Project's Machine last read it (Claude for Claude Code or an `anthropic/` model on pi
  or OpenCode, ChatGPT for Codex or an `openai-codex/` model on them, none otherwise), the
  rotations and **Rotate now** (`manager_rotate`) are below.

On the Project's **Board** tab the Manager's rail stands where the Project chat would: its
state, what woke it, any **Out of usage** notice, **N waiting on you** while Tasks need you (it
opens the tab), any open Project-only Escalations with their options, **N done for you today**
(counting acts since local midnight across page boundaries, excluding Escalations; one click
opens **Log**), the start of its handover, **Open**, and **Ask or tell the Project Manager…**,
which sends your words with `manager_tell`. Guided Escalations that name a Task show their
options directly on the Needs-you card and in the Task's decision area (recommended option first,
each consequence underneath, and **Decline**); choosing an option sends `confirm` with that
option's ID. Escalations without options keep the existing **Review…** yes/no dialog. The words
stay in the box until the host takes them, unless you edited them after sending. **Send** waits
for the host's answer before it sends again, and so does a **Try again** of a failed ask. While
the Manager is paused, **Send** sends nothing. Waiting Tasks are counted across the Flock,
wherever they run. The chat beside the board is then the Flock chat's, since the Project has no
chat of its own. At 1440 points wide and up, the same harness, model and effort dropdowns and default
controls appear under the rail's title. Both headers follow changes to the Project's override
from other clients even while the Manager is paused. In a narrower window the rail folds to a strip above the
board with only its state, what woke it and what waits on you. The sidebar draws the
Manager's state glyph on its Project's row (Asleep, Woken, Working or Waiting on you, named
"Project Manager: <state>"); a Project with no Manager has none.

**Send to Project Manager**, on the bar that counts selected cards, sends their references to
their Projects' Managers. Cards all of one Project's open its **Project Manager** tab and are
typed into the Manager's terminal as one paste with a trailing space and no Enter, as
**Send to…** types; cards of several Projects go to each Manager with `manager_tell`, and so do
references whose Manager terminal cannot be drawn, or is left for another page before it
draws. A card on one Machine goes to its Project's
Manager on the Machine that keeps the Project.

Settings › Agents lists `manager.agent`, `manager.effort` and `manager.fallbacks` under
"Who does the work", beside the steps' own agent and fallbacks; an edit sets the Flock's value.

### A Project's Linear project

A Project can be linked to a Linear project, its planning backlog. The Machine that keeps the
Project reads Linear with its own personal API key, from `~/.config/linear/env`
(`LINEAR_API_KEY=…`; `LINEAR_ENV_FILE` names another file). No agent, chat or log is given
the key. `collie project link-linear --project <id> --linear <the project's URL>`, or
`project_link_linear` in chat, links it. The project must be in the key's own workspace, so a
URL from another workspace is refused and nothing is linked. Linking again replaces the link
and nothing else: the Project's Tasks keep their Runs, history and issue links.
`collie project unlink-linear` removes it.

`collie project linear --project <id>`, or `collie_linear` in the Project's chat, lists the
linked project's open issues, 50 at a time, with the cursor for the next page. Reading takes
nothing into Collie: the board shows only the work taken in. Each read checks that the key is
still for the linked workspace, so a key for another workspace is refused rather than read.
A refused key, a missing permission, Linear's rate limit and an answer with errors each say
what to do, and an answer with errors is never used in part.

`collie task intake --issue PAY-12 --project <id>`, or `linear_intake` in chat, takes an issue
into Collie. The issue can be given as its identifier, its URL or its id. An issue taken in
once opens the Task it already has, even when that Task has no Run yet and even when another
Machine keeps it; the answer names the Machine and the Task. An issue never taken in is
queued as a new Task with no Run, linked to the issue. `--distinct` asks for a separate Task
on purpose, and the issue's first Task stays the one it opens.

One Machine decides for each Linear workspace: the first one whose key linked a Project in it.
Paired Machines ask it, so two Machines that select one issue at the same moment open one Task.
When that Machine cannot be reached, intake answers pending and queues nothing. Ask again once
it is back.

`collie task publish --task <id> --team PAY`, or `linear_publish` in chat, publishes a Task
as a new issue in that team and links the Task to it. `--title` and `--description` give the
public words, and the Task's label and instruction are the default. A Task in a linked Project
also goes into that Linear project. A Task is published once. Before Linear is asked, Collie
writes down the issue id it chose and reserves it for the Task at the Machine that decides for
the workspace. So a reply that is lost, or a restart, never makes a second issue: asking again
reads the issue back by that id and links it. While that is unsettled the answer is pending,
and another Machine that selects the new issue opens the original Task. Asking with another
team, or with a key for another workspace or user, is refused, and nothing is sent.

`collie task progress --task <id> --event <id> --text "…"`, or `linear_progress` in chat, puts
one update on a linked Task's issue as a comment. Three kinds of event can go out:

- a decision or resolution posted on the Task;
- a challenge that is still open, which goes out as a blocker;
- a Run of the Task whose merge is recorded, which goes out as a delivery.

Comments, answers, plan drafts and every other post stay on the Task. `--text` gives the public
words, and words that name Collie or its process are refused. Each event goes out once. Asking
again, with any request id, answers with the comment already on the issue. Asking with other
words is refused. Before Linear is asked, Collie writes down the comment id it chose. A missing
key, a refusal or a rate limit says what to fix, and the event can be asked for again. When the
reply to a create is lost, the answer is pending. Asking again reads the comment back by its id,
so a pending update never becomes two comments.

With a key, **Connections** reads Linear as that key's user and workspace. Without one, it
reads the Linear MCP server that agents use, as before.

### Proposals and Guidance

A Project's **Manager**, or any agent, can propose an instruction for a Project: guidance,
with the rationale for it and the Task it came out of. Nothing becomes guidance until you
accept it. **Guidance** in the sidebar lists the proposals waiting for your answer first,
each with its rationale and its Task: **Accept as it is** keeps its wording, **In my words…**
opens the wording for you to change and accepts yours instead, and **Reject** says no. Each answer names the proposal's exact contents, so a proposal that
changed since you read it is refused, and a proposal already answered cannot be answered
again, so a second accept never replaces the wording you chose. Below them, **Approved** lists
what you accepted, in the words you accepted, with what was proposed when you changed it, the
rationale, who proposed it, the Task, and who approved it when. **Write guidance…** adds
your own instruction to a Project, the one the page or board is open on unless you pick
another; it is proposed and accepted in your words at once.

The sidebar's Guidance is every Project's, with each card naming its Project, archived ones
too: a proposal from a Project you archived still waits here for your answer. The same records are `collie project guidance` on a terminal and `collie_guidance` in
chat; `collie confirm <id> --hash <hash> --text "<your wording>"` accepts one in your words,
and `collie decline` rejects it.

A Task's **Overview** has **Project guidance**, which opens the Guidance of the Project the Task
is in when you press it, so a Task you moved to another Project opens its new Project's. A
Project chat's header has the same shortcut for its own Project. Either shows that Project's
guidance only.

**Following** narrows the board in the scope you are in — the whole Flock or one Project —
to the Tasks you follow. Following is your interest, not a decision: a followed Task stays
in whichever section its state puts it in, so it moves from Working to Needs you when it
needs you, on both boards.

Each card's **Flow** strip sits under its sentence: the leading Run's Steps, a gap,
then the release. The glyphs show their states and the label names the current Step.
With more than ten Steps, done Steps fold into one counted glyph; release glyphs stay
separate. Press the strip to open the Task's record on **Flow**. Older hosts show no strip.

A card of a Task with several merge requests has a line for each under its sentence: its
state, whether it is ready to release at which head, and what it waits on, with an **Open**
of its own. Its record has a tab for each, in place of the one **Merge request** tab, and
its **Flow** a **Release** row for each, named by its merge request. A
merge request that Tasks on more than one Machine hold is drawn once, on the first of those
cards, with an **on <Machine>** link to each Machine's Task. A link only opens that Task's
record: what is done there goes to that Machine's host, never to another. A card with one
merge request on one Machine, and every card from a host older than the list, is drawn as
before.

A record opened through its Task lists every Run of the Task on **Flow**, newest first and
numbered from the Task's first. The Run the record has open is expanded with its map; every
other Run is folded to one line: its number, Workflow, state, when it started, its Machine,
what it did to each merge request (**opened !609**, **pushed 3 heads to !609**, **no
change to !609**, or **pushes to !609 not recorded** for a Run from before its host kept the
push ledger), each naming its merge request,
and its Disposition. Pressing a folded line opens that Run on Flow and folds the one open
before, so one Run is expanded at a time; **Older Runs** pages in the rest. A superseded Run
is greyed but keeps its own status: a failed Run still reads **failed**, followed by
**superseded by Run 8**, which opens Run 8, or **superseded by Run … on <Machine>** when its
successor is on another Machine, which opens that Run on its Machine. The successor's line
reads **takes over from Run 7**, linking back. A link to a Run on a page not yet read pages
it in and expands it, and one to a Run of another Task opens that Task's Runs. A host older than these facts draws the lines without the merge request words
or the Disposition, and a record opened outside a Task shows its map alone.

Every Run but the Task's newest offers **Mark superseded by…**: a picker of the Task's Runs
admitted after it, the newest picked, which records `superseded` naming the Run you pick.
The Run's own status stays as it is; what it owes moves to the Run picked. The Task's latest
Run, while it is parked or failed and its host offers the follow-up that takes over its
directory, also offers **Take over in a new Run…**: one confirmation starts that follow-up and
then marks the Run superseded by the Run it started. Should the second step fail, the record
says the new Run started but the old one was not marked, and **Mark superseded by…** is still
there to do it. A card's **Mark superseded**, for a Task with a Run later than the card's,
opens the same picker on the Task's Flow; with none, it is recorded as before.

The map has one row per Run, oldest first, then Release. A Change run's row whose
starting Step is a Step of the open Run is drawn beneath that Step, with its merge request
named beside its Machine; any other row is drawn as its own. A row
wraps its Steps to the record's width under a line naming the Run, its Machine and who
started it; a long Step name is shortened, and its hover and spoken name give it whole.
Selecting a Step turns the map into a rail: each Run on one line, its Steps
scrolling along it, with the selected Step kept in view. Below the rail, a context
column holds the Step's name, its status and time, its actions, what the Step is for,
then its role, agent, model, start and end, later attempts and answers, and its Slices,
rounds and Repo runs; a fact a Step lacks is left out. The rest of the record is the
Step's work. Drag the line under the rail or beside the column to resize them,
or focus the line and use the arrow keys; double-click resets it, and the sizes hold
for every record. A record narrower than about 670 px puts the column above the work
and folds all but what the Step is for behind **Details and runs**. Repo runs stay grouped under their
Wave headings. A completed prefix of Slices or rounds folds into a counted entry that can
be expanded. **Open in** follows the selected Step's work to Plan, Review, Evidence,
the merge request, Terminal or Log. Selecting an earlier Run keeps the same Task's
map in view; the header names that Run and links back to the leading one.

The map is one Tab stop. Left and Right move along a row, Home and End go to its
ends, and Up and Down move to the nearest position in the adjacent Run's row. Enter
inspects a Step; Escape closes it and returns focus to the map. Current Steps
and Steps that need you are announced once as they change. A link to a Machine out
of reach is faded and says **as of** its last notice's time. A Run absent from the
board is named **not on the board** and opens nothing. A host without a Flow keeps
the record's earlier tabs and opens on Summary.

Each Step's inspector and hover show its usual time once this Machine has three
completed calls of that Step in the same Workflow. It is the median of the last
ten calls, with each item or round counted separately. Past twice that time, a
running Step says **Longer than usual**, and the line above the Flow offers its
current action beside the warning. The warning changes no card sentence or section.

**Pause before Review** arms a pause on the edge before Review; **Don't pause**
takes it back. Reaching it holds every kind of Step before its work, and
**Continue** releases it. The pause records who asked. **Note for Review…** leaves
words for that Step's next prompt. Its unread count appears on the node, and the
inspector lists authors, times and read status with Edit and Remove while unread.
**Retry with a note…** starts with why the Step failed; **Send and retry** leaves
the note and resumes the Run. The next prompt reads it, and a Step that makes no
prompt keeps it unread.

Each Flow node offers only what can work now. Its round button takes its first
action: Watch the agent, Retry a resumable failed Step, Answer a question, Review a
proposal, Continue a hold, Open the merge request or pipeline, or Start an offer.
Retry says which done Steps it keeps. Questions and proposals can be answered in
the inspector. **Tell the builder…** addresses that Step's agent. The node's menu
and the inspector hold its remaining actions; the row's name and **Run controls**
hold that Run's hold, release, stop, resume or follow-up. Shift+Enter takes the
focused node's first action; Shift+F10, the menu key and a right-click open its menu.
The line above the map carries the current node's action too. Saved Flows offer no
actions until their Machine is reached again.

The work shows the selected Step's own **Terminal**, **Log** and **Evidence**,
or the Slice or round picked in its list, under why it failed or its question where it
has one. Its terminal is the same live core terminal as the Agents tab: typing reaches
that agent, and selecting a Step of another agent switches to that agent's pane.
Switching away releases the pane. The pane is resized once a resize of the record
settles, not at every step of a drag. **Focus**, or Ctrl+Shift+F (Cmd+Shift+F on a Mac)
even from inside the terminal, gives the work the whole record below its header;
the same keys or Escape restore it. Neither reconnects the terminal.
The Log is bounded by Step start markers; where its beginning is older than the
tail shown, it says so and links to the full Log. Evidence lists only that Step's
Verifications, narrowed to the picked Slice or round. Each part shows its count.
A working agent opens on Terminal; a failed Step shows its failing command and the
last output above Retry, with its Log below; a check opens on Evidence; other recorded work opens on
Log. **Full Terminal**, **Full Log** and **Full Evidence** open the Run's whole tab.

Desktop is released with Collie, under the same tag and version. Install it for your user,
on Linux with a desktop entry and on a Mac into `~/Applications`:

```sh
curl -fsSL https://github.com/cego/collie/releases/latest/download/install-desktop.sh | sh
```

The script downloads the latest release's installer and uses it only once the download
verifies against Collie's release key. Any `openssl` will do. On Linux it runs the installer.
On a Mac it attaches the DMG without opening a Finder window, copies **collie-desktop**
into `~/Applications`, replacing an older copy, and detaches it again; open it from
Spotlight or the Dock. An Intel Mac is refused: Desktop is released for Apple silicon only,
and the terminal CLI works there.

On a Mac, Desktop sets a menu bar (Collie, Edit, Window) so Cmd+C, Cmd+V, Cmd+Q and the
other standard shortcuts work.

Until a release is notarized by Apple, a DMG downloaded in a browser is quarantined and
Gatekeeper refuses to open the app in it. The script avoids that: `curl` sets no quarantine,
and the app it copies is signed. If you did download the DMG in a browser, install with the
script instead.

**On a Mac, the Mac is Local.** Agents run on it as they do on Linux. A VM is a second
Machine only if you want agents to run there too: add it with `collie machine add <name> --target <ssh target>` and
Desktop shows it beside Local. bodil's `--vm` backend is bodil's own business and not a
Collie Machine, so a VM bodil uses needs no Collie Machine entry for that.

Desktop opened from Finder, the Dock or an app launcher starts without what your shell's rc
files set: launchd's short PATH on macOS, and on Linux none of what `~/.bashrc` adds once it
is interactive, such as `mise activate`. So at start it takes your interactive login shell's
environment (`$SHELL -ilc`), including its PATH, finding `hc`, `collie`, `claude`, `git`,
`ssh` and the tools your checks run, `bun` among them, as your terminal does. Having it,
Desktop runs local scripts and `collie` in a plain `/bin/sh -c`, since a login shell's
profile may reset PATH. If the shell fails or does not answer within five seconds, Desktop
keeps the environment it was given, runs them in a login shell as before, and logs why.
Children never get what the old launcher set for Desktop itself.

The SSH agent is the one exception. An rc file may start an agent of its own, such as
`eval $(keychain --eval id_rsa)`, that holds a key only once a terminal has asked for its
passphrase, and an SSH connection Desktop opens has no terminal to ask in: it would fail with
`Permission denied (publickey)` until you next open one. So Desktop asks each agent with
`ssh-add -l` and takes the login shell's `SSH_AUTH_SOCK` only where it holds keys or the agent
Desktop was started with — your desktop session's, such as GNOME Keyring's — holds none;
otherwise it keeps its own, and logs that it did.

It shows up as **Collie**, with the Collie mark — the dog on the white tile the board
shows, which reads on a dark taskbar too — in your app launcher, on its window, in the
taskbar and at the top left of the board.

Desktop then keeps itself up to date. It checks the latest release when it starts and once
an hour has passed, by the clock, after; it looks each minute, so a check missed while the
computer slept runs within a minute of waking. A check that could not reach the releases is
tried again five minutes later. It offers only a version newer than its own and downloads it
in the background. A check is given up after two minutes, a download after thirty and the
fetch of its signature after one, so one that hangs never holds up the next or a restart. A version whose download does not verify is not fetched
again; a signature that could not be fetched fails the check, which is tried again, rather
than refusing the update. **Settings**, under **About**, shows
Desktop's own version with **Check for updates**, which checks now and says what it found: "Collie 0.34.0
is up to date", "Downloading 0.35.0", the ready notice below, or why the check failed. A
check asked for while one runs joins it rather than downloading twice. It installs nothing until the
tar it would install verifies against the same key, because the updater's bundle hash is
not authentication. An update that is unsigned or does not match is thrown away and said
so. One that verifies is announced by a small notice at the sidebar's foot, whichever page is
open: "0.33.0 ready". Pressing it opens **Restart now** and **Later**. The notice takes no
focus. **Later** puts it away until a newer version is ready; meanwhile Settings, under
**About**, keeps **Restart Collie**. While an update downloads the toolbar says so. **Restart now** is asked once
however often it is pressed, and a restart that did not happen says why in the notice.
Desktop never restarts itself: an update that is ready when
you quit is installed the next time you start Desktop. It updates itself the same way on a
Mac. On Linux, [`collie upgrade`](cli.md#upgrading)
on this computer also stages the same update for Desktop, verified the same way, so the CLI and
Desktop move together; a running Desktop announces it within a minute. A ready update stays
announced through later checks, even one that fails, and while a newer one downloads. A Desktop run from a checkout
(`bun run start`, or any build that is not the stable channel) never updates itself, and
**Settings** says so. The new
Desktop then upgrades your released Machines to its version as they connect.

Desktop keeps only what it uses. When it starts it removes every staged update but the one
it is running, which is the base the next update is patched from, and one staged and not yet
installed; every runner copy but its own version's and the newest; usage lines over 30
days old; and the SSH control directories, with their masters, that an older Desktop
left behind. [`collie cleanup`](cli.md#cleaning-up) lists the same files of Desktop's, as
the kind `desktop`, on a computer that has Desktop
([ADR-0045](adr/0045-collie-removes-what-it-made-once-nothing-needs-it.md)).

The Machines are this computer and every machine in core's machine list (`hc machine ls`),
known by core's name. Collie keeps no separate terminal-machine roster. Go to pane on an agent on another
Machine's core attaches to `<machine>/<terminal>` through this computer's core. A paired Machine is reached through Local's host and its paired
link, without an SSH login. Commands, upgrades, doctor and credentials use that host's
shell operation. Desktop uses SSH for a login's port forward, onboarding, an unpaired
Machine's board, and a paired link's fallback while the link is away, which can start the
far host. Each rides the Machine's one shared SSH connection, the one the CLI, Local's host
and core's own route to that Machine (its `via`) use too, so Go to pane's attach through
core needs it as well. Desktop opens it, with your SSH config, only when none is open
and it needs one, by running [`collie machine connect`](cli.md#collie-machine); Desktop's
bridge to a paired Machine whose link waits on that connection opens it the same way.
Either way, a login waiting on SSO shows **Waiting for SSO login on _name_** below, and
that one approval brings back the link, the SSH route, core's route for Go to pane and port
forwards together. The connection stays open after Desktop quits, so the Flock stays connected. A
Machine whose link goes direct asks for no approval at all. The Machines page says Paired
link or SSH for the live route; a paired link says which way it goes, "Paired link ·
direct" or "Paired link · over SSH" with why direct failed, and a link waiting on an SSH
connection says so, and that Desktop opens one when it next connects.

Desktop pairs an unpaired Machine on the shared SSH connection its route opened. An older Collie
without `machine invite` is paired after upgrading; a failure is a notice and is retried
on the next connection. A successful pairing uses the link on the next connection.
A Machine reached two ways is shown once, preferring a paired
link, then the first in core's list (this computer before SSH). It is named by core's Machine name, or the hostname here, and
two Machines with one name show as `name (ssh target)`.

A Machine Desktop cannot show live says why above the board, by name:

- **Out of reach** — SSH or its bridge failed, or the connection dropped, with what it said.
  Its cards stay on the board, dimmed and marked "as of HH:MM" (when it was last live),
  with every action on them off. Desktop tries again by itself, waiting 1 s after the first
  failure and twice as long after each one after it, up to a minute, and opens the SSH
  connection again if it has gone.
- **Waiting for SSO login on _name_** — the SSH connection is waiting on an SSO login (the
  sshd printed a line naming SSO, to `collie machine connect` or to a paired Machine's
  bridge). Its board appears once the login clears; nothing has to be
  pressed.
- **Log in to reach _name_** — the SSH connection goes through kssh, and its ssh agent
  holds no valid key. Desktop runs kssh with `KSSH_NO_BROWSER=true`, so its retries never
  open a login tab. **Log in** runs `kssh login` on this computer, which opens one; once it
  finishes, Desktop connects again, and if it fails the callout says why.
- **Collie isn't installed on _name_** — the machine answered, but its login shell has no
  `collie`. **Onboard** onboards it, as below. Until it has a host, it is known by its
  core Machine name. Once a host there answers, it becomes the Machine that host's
  installation id names, as one more Machine or as the one already shown.

Desktop keeps the Flock on its own build. When a Machine on a release older than Desktop
connects, Desktop runs `collie upgrade --to <its version>` there through the same route
as the bridge. No prompt is shown, and a notice says "vm-mk upgraded 0.26.0 → 0.27.0".
Desktop then opens the Machine again, and the new build replaces the old host, as any
newer `collie` does. Desktop never stops, signals or restarts a host itself. It asks a
Machine at most once each time it connects. One whose upgrade failed says why in a notice,
is shown as it is, and is asked again the next time it connects, so a Machine out of reach
at launch follows Desktop once it is back. One that upgraded but did not move is shown as
it is. A Machine on a development checkout (a non-release branch or tag,
uncommitted changes, or commits its remote lacks) is never upgraded. **Machines** shows its
build as "development build <version>+<sha>", and never counts it behind on its version. Desktop reads any host inside
the protocol window ([ADR-0038](adr/0038-the-host-builds-and-serves-the-board.md) D5): its
own protocol version and the one after it. A host whose board is newer than that, or one a
newer collie serves that Desktop cannot decode, is not shown, and its row says **Update
Desktop to see _name_**.

A host that is not running needs nothing from you, because the bridge starts it. Desktop
saves each Machine's last board on this computer, at most once a second, under
`$XDG_DATA_HOME/dk.cego.collie.desktop/<channel>/machines/` on Linux, or
`~/Library/Application Support/dk.cego.collie.desktop/<channel>/machines/` on macOS. At launch it shows those boards
dimmed, marked "as of", until each Machine's connection is live; a board saved through a
Machine no longer reached or listed is not shown.

Every Decision and action a card has is on Desktop's cards, and goes to the Machine
the card is on. A question card shows the first two lines of the question and its options; **Answer…**,
in the card's menu (on the card for a question with no options), or **Answer 3 questions…** on the card where the Task's Runs have three
open, opens a
dialog that takes you through them one at a time: "Question 1 of 3" with the Workflow and
Run that asks, the Machine it runs on and the agent that asked, where an agent did. Two Runs
asking a question of the same name are two entries, and each answer goes to its own Run.
It shows the whole question in a body that scrolls, then its solutions in the order
the host gives them, the recommended one marked **Recommended** and each with what it leads
to, and **Hold the Run** where the host offers it. Nothing is picked for you: the arrow
keys, Home and End move the choice, Space or a click picks, and **Submit answer** or
Ctrl/Cmd+Enter sends it. A question answered in words has a field instead. Below them,
**Send to <agent>** tells the agent the host names something else instead, which sets the
question aside; Enter in that field sends nothing, its button or Ctrl/Cmd+Enter does. The
line under the solutions says `Sending…`, then `Answered: <title>`, `Run held · question
still open`, or the host's reason for refusing, with your pick still shown and nothing sent
again; trying again after a lost connection sends the same request, which the host takes
once. Back and Next move between them without answering. The Task's **Overview** shows the
same questions at once, each under its source line, and answers them the same way. A question that arrives while it
is open joins it, and one answered elsewhere stays, marked "No longer open". Esc closes it
at any time and keeps your pick and your words. The record's Flow shows its open question
the same way. A proposal is read in a record whose Confirm stays off until all of it has been on
screen, then sent with its id
and content hash. Each card's `⋯` menu offers every one of the card's actions once, in
groups:

- **Open** — Open the Task, Go to its terminals (while an agent is live), Chat about this
  Task, and Open merge request (Open pull request on GitHub) for each one, which opens it in
  your browser.
- **Guide** — Steer…, Attach files… and Check output….
- **What it offers** — each offer the Run can take, asked of its host when opened, with a
  field for each argument, then **What it offers…**. Offers held back for one shared reason
  read as one line: while the Run is still going, "Release, Merge, Stage and Keep going open
  when this Run finishes." A lone offer it cannot take stays visible with its reason and
  cannot be selected.
- **Run** — Hold run or Resume, Stop run, and Mark merged, abandoned or superseded.
- Then Select for filing, Mark seen while the card is unseen, and **Details**.

The card leads with the same first action. Following a check's output is not on Desktop yet.

A finished delivery's menu lists Release and Stage for each merge request, on its owning
Run.

**Details** opens a drawer beside the board with the Task's raw facts, each only when it is
known: its Reference (`machine:task-id`), Branch, Machine, what its agents fall back to,
and its Linear issue; why it is held and by whom; its park's recorded text and recovery
attempts; its Runs, numbered oldest first, with each one's workflow, id and how long it
took; the paths its Runs worked in on the Machine; and its Run's own facts: Run, Machine,
Directory, Status, who started it, when it finished, its revision, diff base and handoffs,
its agents with the harness, model and effort each ran on, its steering, its reports, its
check's last lines, and its offers with their owning Runs and any refusal. The card itself no
longer shows the park text, the recovery list, the holder or the fallback; it keeps the
park's sentence and its retry. The record's header has a **Details** button that opens the
same drawer.

Each card names its merge request as its forge does: "merge request `group/app!42`" and
"its pipeline" on GitLab, "pull request `cego/collie#30`" and "its checks" on GitHub. The
same words are in the record, the record's **Merge request** or **Pull request** tab, a
link card (`!42` or `#30`), the "opened" notification, chat's line for a Run and
`collie run show`. Marking one merged or superseded records its short label, `collie!151`
or `collie#30`.

**Go to pane** opens the card's record on its **Agents** tab. It asks the host for
the Task's live agent that is blocked waiting for you, else one working, else its newest
live agent. Desktop attaches to that exact core terminal through this computer's
`herdr-core connect`; a remote terminal uses `<machine>/<terminal>`. Core reaches the
Machine over its shared SSH connection, so attaching asks for no second login.

The terminal shows core's current screen and its last 1000 lines of history. Typing and
pasting reach that agent; Esc and Ctrl+C go to it, while Ctrl+C copies selected text.
The wheel scrolls its history. Resizing the window, record or Flock chat resizes the
terminal. Leaving the tab or closing the record releases the attachment. A slow viewer
is repainted from the current screen instead of replaying a backlog. A terminal that
ends says why, including its program's exit code where core supplied one.

Where a Task has several live agents, the tab strip lists them by role and status glyph.
Picking another releases the shown terminal and attaches to the chosen agent; a tab not
drawn keeps the status the board serves. Each terminal has a one-line header: the agent's
role, Working, Waiting on you or Idle, its harness and model ("default" when the harness's
own), its Machine, **Split**, **Pop out** and a menu with **Reconnect**. **Split** draws the
next agent's terminal beside the shown one, both live. Keys go to the terminal last clicked,
and closing the split keeps that one; a dropped file goes to the terminal it is dropped on. Each terminal ends on its
own, with its reason and **Reconnect**, while the other keeps drawing. **Pop out** moves a
terminal, still live, into a window of its own with the same header. It stays open while you go to
the board, a Project or another Task, and closing it releases the terminal. The record draws
the next agent in its place. Choosing a popped-out agent's tab brings its window forward
instead of opening it twice. Desktop holds up to sixteen pop-out windows at once; a seventeenth Pop out is refused and says why. A pop-out
takes dropped and pasted files, placed on its own Machine, and its header keeps following the
agent's harness and model after the record closes.

A Task whose card carries its live Task chat lists it first in the strip, as "Task chat",
before its agents; a Task without one lists none. A Task with no Run yet, or no live agent, opens on its
Task chat; once its harness exits and the card stops carrying it, the tab is gone. **Chat about this Task** asks the Task's
host for its Task chat and opens it there, attached to its core terminal by name, with the
same header: the status core reports, the chat's harness and model, and its Machine. Its
menu adds **Copy attach command**, which copies the command the host answered (`hc attach
<task>-chat`), so the same session can be opened from a shell. A host too old to start a
Task chat opens the chat Desktop draws itself beside the Task, as before, with no error.

**New Task** in the title bar and **+** on the Planning column open the same form.
Type the goal or paste an issue link. Return adds a line. Choose **Create Task** or press
**⌘Return** on macOS or **Ctrl+Enter** elsewhere. Desktop queues the Task and opens
**Plan & chat** to plan the work with its Task chat. Nothing runs until you hand over the plan.

- **Machine** and **Project** start with the live, unarchived Project in view and its Machine.
  Otherwise Desktop chooses this computer if reachable, then the first reachable Machine,
  with **Unsorted** selected. Changing Machine resets Project to Unsorted.
- **Checkout** starts with the only checkout matching the Project's repository on that Machine.
  With no repository, no match or several matches, it starts at **Projects root**. You can
  choose a different checkout by path. While Desktop looks for a match, keep typing or
  choose **Projects root** to continue immediately. If the read fails, choose **Retry** or
  **Projects root**. Changing Project starts the choice over.
- Tab and Shift+Tab move through the form. Open a picker with Return or Space, move with
  the arrow keys and press Return to choose. Escape closes the picker first, then the form,
  returning focus to the control that opened it.

The form stays open during creation. If creation fails, the goal and choices stay in the
form so you can try again or cancel. A host too old to queue a Task says so here. If the
host does not accept a workspace for the Task chat, Desktop asks again without one. If the
chat fails to open, **Try again** on **Plan & chat** opens the same Task's chat.

On **Plan & chat** you plan with the Task chat, and the panel beside it shows what the chat
writes. The chat writes the plan to the Task spec (`task_edit_spec`), and the panel draws its
current revision as the board says it moved: the objective, then each ticket with its number,
title, how many acceptance criteria it has and its repository. **Read and review** opens the
plan reader on the spec beside the chat, with the spec and each ticket as its files (a ticket as
Hand to Collie writes it), rendered or raw; **Back to the plan** returns to the panel. Before the chat has written one, the panel says "No spec yet". Below the
spec, the host says whether the plan is ready to hand over: "Ready to hand over" with the
revision's ticket and criterion counts, or, under "Before it can be handed over", each thing
still missing in the host's words. Desktop never decides this from the spec itself. Once a Run
was started from that revision, the panel names it instead. A host too old to say shows the
spec with no readiness. A Task whose Run has a plan shows that plan, as below, under the spec
when the Task also keeps one. The whole panel scrolls as one, so every question, ticket, **Read
and review** (beside the revision) and the readiness under the Run's plan can be reached however
long the spec is. In either reader the list of files scrolls on its own, so the last ticket of a
long plan opens like the first. While the Task is in Planning, the spec reader holds
**Approve: Hand to Collie…** under its bar, outside the spec's scroll so it stays in reach, which opens the same Hand to Collie form, and the
Task's header hides its own Hand to Collie while the reader is open. Until the host says the
plan is ready, it says what is still missing in the host's words instead, wrapped to the
reader's width and scrolled with the spec, so a long list never pushes the spec out of reach; while the host's ready revision is newer than the one shown, it names that
revision and waits for it to be read. There, on a Machine whose Collie takes comments for the
Task chat, selecting text in the spec or a ticket opens the comment box, before any Run exists;
those drafts are the Task's own, and go as plan comments do below. In either reader the drafts sit
beside the file only where the reader is wide enough for its files, a readable file and the
drafts; otherwise they sit under the file and share its height, the drafts, recipients and Send
scrolling together, so they never cover its controls. Drafts already written stay listed and
editable even when the Task chat has refused them; with no other recipient, Send says nobody can
take them yet. Outside Planning the reader
has no Approve and takes no comments.

**Hand to Collie** in Desktop starts the Run from a ready plan with one click. It is on the
panel under the readiness, as the Planning card's button and in the Task's header, and only
while the host says the plan is ready; once a Run was started from it, the card and header
say "Handed to Collie as <run>", in Planning and after it, beside the Task's other actions. It opens one sentence, such as "Build it with
implement on vm-mk, in collie, from spec revision 3: 4 tickets, 11 criteria. When the merge
request is open, ask me.", and **Start the Run**, which sends that revision once.
**Change…** shows the Machine, which is the Task's own, and offers the Workflow (only those
that build from a work source), its inputs at their defaults and the workspace, which starts
as the checkout the Task chat planned in; emptied, it is the Projects root. A workspace you
type is read with Enter, and Start waits until its Workflows are read. A refusal stays in the
form in the host's words; a revision that moved since offers **Reload the summary**, which
starts again only a newer revision that is ready. An answer that comes back after a Reload is
named as that older revision's ("Revision 3 was refused: …", or the Run it started) and leaves
the newer one startable. A Run started from the revision while the
form is open, from anywhere, is named there and turns Start off. A host that takes no `task_start`
shows no Hand to Collie.

The Task's open Decisions show above the plan, under **Needs you**: each Run's question with the
same form its card and Overview answer it with, and a Proposal, such as an agent's hand-over
waiting for your yes, with **Review…**, which opens the card's proposal to read and confirm.
An answer given here, on the card or in chat clears it everywhere with the next board update.

**Send to…**, on a card's menu and on a Task's Overview, types the Task's reference, such as
`vm-mk:task-fc021352`, into a terminal: one paste with a trailing space and no Enter, so you
finish the sentence yourself. It lists the panes drawn now (a record's shown, split and Flow
Step panes, and every pop-out window), then each live Task chat that is not drawn, each with its
status. Choosing a pane types into it and focuses it, bringing a pop-out window forward;
choosing a Task chat opens its Task's record on it, as **Chat about this Task** does, and types
once its terminal draws. Leaving that record or its Terminal tab before then types nothing, nor
does a host that does not open the chat. While the Task's Project has a Project Manager, the list
ends with it; choosing it opens the Project's **Project Manager** tab and types once its terminal
draws. Dragging a card onto a pane is not offered yet.

The quick switcher (**Ctrl K**) lists terminals too, under **Terminals**: each board Task's
Task chat, live ones first with their status and the rest as "Not started", then the panes
drawn now. Choosing a live Task chat opens its Task's record on it;
choosing one not open asks the Task's host to start it, as **Chat about this Task** does. Choosing
a drawn pane, a Task chat drawn included, focuses it where it is, bringing a pop-out window
forward or giving a Flow Step's pane the keys, and attaches nothing again.

The tab
does not switch by itself when agents start or stop work. **Reconnect** looks up the
agent the tab showed again, so a recovered agent's new terminal is found, and never moves
to another agent at work: only picking one does. An agent whose pane ended stays in the
switcher, marked ended, and the tab names it: "The pane of <agent> disconnected". Until it connects,
input waits and resizes do not reach the previous terminal.

While the record's Machine is out of reach, the record says so with that Machine and the
time it was last current ("Not current: vm-mk is out of reach; showing what it last said,
as of 14:05"), and the pane's bar says **Out of reach · last drawn, as of 14:05**. When
the Machine comes back, a pane its loss ended reattaches to the same agent by itself; a
frame the lost pane sends late is dropped. Records and evidence on other Machines stay
usable throughout.

**No pane** means the host found no live core terminal for that agent. Pick another
live agent, or resume the Run if it needs to start again. Collie opens no old Herdr
client or controller as a fallback.

What came of each action, or the
host's own words for why not, is said in a toast, and **Try again** on a failure sends the
same request again, so a host that took it before the answer was lost does it once; the card then changes from the host's
stream like any other change. One click is one request, whatever fails after it: a refusal,
a renewed connection, or the window's own channel to Desktop. An action counts as done only
on the host's reply. Desktop waits 30 s for it, and sends the same request again when none
comes, 3 times in all (a Cleanup sweep is the exception: below); a request that landed earlier reads back as a repeat, never a second
write. A refusal or a failed connection is said at once and not tried again by itself; only a
filing whose entry could not reach its Project's Machine keeps its **Try again**, since that
answer is not final. After
the third wait it says "vm-mk did not confirm the answer to r-1 within 30 s, 3 times. It may
still land; Try again sends the same request, which vm-mk takes at most once." An action
Desktop does not send, such as one from a dialog opened before its Machine dropped to a
saved board, says it was not sent and why. Each answer is tracked on its own until that
Machine's board no longer has its question open: in the dialog, in place of that question's
controls, "Sending Ship it to vm-mk…" and then "Answered Ship it; waiting for vm-mk's
board"; on the card, the button counts only questions with no answer on its way, and once
every one has an answer on its way the card says so in place of the button, as "Sending 2
answers to vm-mk…" and then "Answered 2 questions; waiting for vm-mk's board". A refusal,
or the last wait, gives that question its controls back, and the card its button. Every one is recorded on that Machine as `desktop`,
with this computer's name, and on this computer in `actions.log` beside `flock-chat.json`
(`$XDG_STATE_HOME/collie-desktop/`): a JSON line per attempt with when, the board or the
chat, the Machine, the request, the kind, the Run or proposal and the attempt, ending
`accepted`, `repeat`, `refused`, `timed-out`, `failed` or `not-sent` with the reason. It
holds ids and kinds only, never an answer's value, a message's text or a file: a reason
that quotes one has it replaced by `…`. Past
1 MiB it starts again, keeping the last as `actions.log.1`.

**Workflows** lets you read the Flock's Workflows and Personas and start a Run. It shows
the shipped and user Layers. It is one view for the whole Flock, since every In sync Machine
has the same definitions: it reads this computer's Machine where that is connected, else
the first connected Machine, names the Machine it read under its title, and reads again
each time it opens. A list down its left side has the Workflows, each marked where it would
not construct, the modules that would not load, the Personas and the Persona files that
would not load, with a jump to each section; each entry gives its full title, its id and the
start of its description. The rest of the page shows the one chosen. A Workflow shows its
Inputs, what it offers next, its result and failure schemas, the options the host settles,
its metadata and each of its files: the module highlighted and its Markdown rendered. A
Persona shows its instructions rendered. A read that failed — no Machine connected, a renewed
connection, or an older Collie refusing it — is said on the page in its own words. Choose
**Start a Run…** to open the start form on the Machine that supplied the Workflow definition.

**Machines** is a page that lists every Machine Desktop reaches — this computer first, then
core's — with how it stands, and is where Machines join the Flock. Each joins the same way:

- **Add Machine** takes an SSH target and a name, filled in with the first `Host` in
  `~/.ssh/config` that has no wildcard and is not a Machine yet. It first tests the
  connection: ssh reaches the target in batch mode, and `uname` names a platform Collie has
  a runner for. A failed test is shown with its reason, and nothing is saved or routed. Once
  both pass, it opens the Machine's shared SSH
  connection, asks for its SSO approval where needed, onboards it, then adds it to core
  with a `via` that rides that connection. Core uses the Machine's default session and
  never logs in by itself.
- **Onboard** on a Machine core already has, or on this computer, onboards it there.
  It is the same button on a Machine whose Collie isn't installed.

**Clean up…**, beside **Add Machine**, opens a dialog listing every Machine on the page with
what a sweep there would free and remove now ([Cleanup](#cleanup)). What it would remove is
grouped by kind, largest first, each kind with its count and size, opening to each item's
path, size and reason; **Kept N** opens to what Collie keeps there and why. A Machine with
nothing to remove says "Nothing to remove now". Every Machine that listed starts chosen,
**All** and **None** change that, and a line under the list says what the chosen Machines
would free together, sized as `collie cleanup` prints it. A Machine Desktop doesn't reach
shows its state and why, and can't be chosen; one Out of reach, Waiting for SSO or Needs an SSH login adds that
its host still cleans up there every ten minutes. Each connected Machine is read on its own,
and its row fills as soon as that Machine answers, so a slow one holds back no other; until
then it says how long it has waited, "Reading… 23 s", and can't be chosen. A listing is
waited on as long as its Machine stays connected, and asked again over the new connection
when its connection is renewed or breaks; it gives up 2 minutes after it was asked, saying
its host did not answer within 2 minutes or its connection did not come back. One whose
listing failed, or whose Collie is too old to list, says so and can't be chosen; so does one
that wasn't connected when the dialog read. Each of those offers **Read again**, which asks
that Machine alone for a fresh 2 minutes, until any Machine has been swept from the dialog.

**Clean up 2 Machines** ("Clean up 1 Machine" for one) under that line sweeps every chosen
Machine at once, each on its own, with no question first: its host does the same every ten
minutes. From then on the choice is fixed and each chosen row says Cleaning… while its host
works, which includes waiting for a sweep the host is already making. A row then says
"Freed 3.2 GiB" with what went grouped by kind as before, or "Nothing removed", and **Kept N**
with each kept item's reason, including anything the listing offered that the sweep judged
again and kept. A sweep that failed says "Not cleaned" with the reason, and **Try again**
sends that Machine's sweep again under the same request: if the first sweep finished, or
is still running, its host answers with that sweep's report rather than sweeping twice.
A sweep is waited on for up to 10 minutes, not resent at 30 s as other writes are: one that
deletes gigabytes can take longer. It is sent again only when its Machine's connection is
renewed or breaks under it, under the same request and within the same 10 minutes, so the
host answers with the first sweep's report. While the Machine has no connection its row says
"Cleaning… waiting for vm-mk to reconnect". With no reply by then the row says "vm-mk did
not finish cleaning up within 10 minutes. It may still be sweeping; Try again asks for the
same sweep." Each send is a line in `actions.log`, of kind `cleanup`, with its attempt
number and how it ended; one the 10 minutes ran out waiting to send ends `not-sent`, "it
did not reconnect within 10 minutes".
Each outcome is also told in a toast, "Cleaned up vm-mk: freed 3.2 GiB" or "vm-mk not
cleaned: …". Closing the dialog stops nothing and the toasts still come; opened again while
a sweep runs, it shows the sweeps as they stand, and opened once none runs, it reads fresh
listings. The button stays disabled until then.

The page opens with one line saying whether the whole Flock is **In sync** with Desktop
("Every Machine is in sync with Desktop 0.35.0"), or naming each Machine that isn't and what
it lags on. Beside it are **Check for updates**, **Clean up…** and **Add Machine**; when a
Machine needs fixing, the page's main button is that fix: **Check for updates** where a
Machine needs a newer Desktop, otherwise **Sync <name> now** or **Onboard <name>** for the
first Machine that one press fixes. A Machine out of reach gets none, since no one press fixes it.

Each Machine's card heads with its state: **In sync**, **Behind**, **Connecting**, or why it
isn't live (**Out of reach**, **Waiting for SSO**, **Needs an SSH login**, **Collie isn't
installed**, **Update Desktop**). Under it, each thing wrong is one row in plain words, such
as "Out of reach. Desktop shows what it last had and keeps trying." A direct link that fell
back to SSH is one of them: it works, but is slower. What is fine is one grey line, "All
fine: reached, Collie 0.35.0, direct link, …", which also names what the Machine did not
report, such as "Projects root not reported". While a Machine isn't live, everything but its
reach is unknown.

**All checks and sync, onboard, remove** opens every check with the reason its Machine
reported, and the Machine's actions: **Sync now**, **Onboard again** and **Remove** (this
computer cannot be removed). The checks are the Collie it runs — "Collie 0.35.0",
"development build 0.35.0+abc1234", or "Build not known yet" for one never seen live — its
link, its settings, definitions, credentials, harnesses and projects root, and onboarding.
A live Machine is behind on its
version when it runs a release older than Desktop's, which the check says with both versions;
never on a development checkout, and never while Desktop itself isn't a release. It is
behind on settings when its last settings sync failed, with the host's reason; behind on
definitions when its last sync of the user Layer's shared definitions failed, with the host's
reason — a Collie from before they were shared fails it until it is upgraded, and a
development checkout, which nothing upgrades, says it is updated by hand; behind on
credentials for each credential Desktop holds that it lacks, with why the last give failed
where one did, though never on one its onboarding skipped, which Desktop gives only when the
token is saved or renewed; and behind on onboarding when `collie doctor` doesn't find it onboarded, and
the card lists the missing steps with their fixes. A part not known yet, such as a first sync
not finished or doctor not having answered, is not counted, and a credential Desktop holds
none of is no Machine's to lack: the summary says "Desktop has no GitLab token to give"
instead. **Sync now**, there for a Machine behind on its version, settings, definitions or credentials, does what
connecting would: behind on its version, it reopens the Machine's connection, which asks the
upgrade again and then syncs and gives on the new one; otherwise it syncs its settings and
its definitions, gives it what it lacks, and renews all three channels even at the same version.
This also recovers a broken chat or record connection while the board is readable.
Desktop keeps the Flock's definitions in
`flock-definitions.json` beside its settings, each with its edit's time and the Machine it
came from, syncs each Machine's whenever it connects, and passes an edit taken from one
Machine on to every other connected one. A toast says what it did, red where a part of it failed. The Flock
chat reads the same standing and does the same Sync now through `collie_in_sync`. The header's **Machines** button shows how many Machines aren't in sync, those
still connecting left out.

Beside **Machines**, the header names each **Subscription** and account in use across the
Flock with its busiest window, as in `Claude 72% · ChatGPT 2%`, naming the model where it is
a model's own (`Claude Opus out`): amber from 70%, red from 85%,
and "out" once it is **Exhausted**. Hovering an entry gives its account, when that window
resets and which Machine read it how long ago, and clicking it opens **Usage**, or closes
it when it is open; with nothing read the button says just "Usage". Machines
logged in to one account are one entry, and two accounts are two, each named. A Claude
account is matched by its organization and account, so one email in two organizations is
two; a ChatGPT account by its id and the login's email, because its id is the workspace's
and every seat in it shares it. The provider counts usage per account, so the entry shows
the newest of its Machines' readings. The **Usage** page lists each Subscription account
once across the live Machines, matched the same way: its plan and account, each window of
its newest reading as a meter with its percent and when it resets, as a clock time and
"in 2h 10m", and how fresh the numbers are ("as of 3 minutes ago"). A session or weekly
window also carries a marker for now, the share of the window that has passed (a session is
5 hours, a week 7 days), and says "ahead of pace" when its use is more than 15 points past
the marker, so it runs out before it resets, "nearly used up" from 85%, and "under pace"
otherwise; a window of another kind, or with no reset, has neither. Its bar is amber from
70% or ahead of pace, and red from 85%. One grey line names the Machines logged in to it
("Logged in on mk-laptop, vm-mk · read on vm-mk · Claude's usage endpoint"), each with its
own reading's problem beside its name, such as an expired login. An account read only with
problems is listed with them and no meters. **What happens when an allowance runs out** folds
the Flock's chain, its harness and model then each of `fallbacks`, and each live agent
whose latest launch fell back, with what it fell back from, even on the chain's last
fallback; it opens by itself while one is, until it is opened or closed by hand, and
**Change in Settings** opens Settings. Under **Not read** are a reading no account can be matched to, such as Codex not
logged in, and a Machine whose host gave no readings; one running a Collie too old to read
usage says "can't say; upgrade this Machine". The Machines page shows no usage. Desktop
asks every live Machine when it opens, again each minute while its window is shown, and
whenever Usage opens; each host answers from
its own reading, which is at most five minutes old unless its source is refusing
([Usage](#usage)).

Onboarding downloads the runner of Desktop's own version for that Machine from the GitHub
release, with its `.sig`, and verifies it against Collie's release key before it goes
anywhere; one that is unsigned or does not match is refused and said, and nothing reaches
the Machine. The verified runner is kept on this computer, checked again each time it is
used, and put on the Machine under `~/.cache/collie/runners/` only once what arrived has
the same SHA-256. It goes over the Machine's SSH connection, where `collie onboard` then
runs, even on a paired Machine: a link carries text, and a runner's bytes are not. Desktop
then runs `collie --json onboard --to <its version>` there and shows each step as it
streams: a step that needs root shows the exact command to run and **Retry**, and one
that needs you shows what to open. A Machine onboarding left short lists its missing
steps on its row in Machines, each with its command or link and **Retry**;
onboarding again repairs only what is missing. Once onboarding ends, Desktop tries the
Machine's board again at once rather than after its backoff. Desktop keeps each Machine's
latest onboarding on this computer, beside its saved board. Whether a Machine is onboarded
is `collie doctor`'s to say: once a Machine is live, and after each onboarding of it,
Desktop runs `collie --json doctor` there, and its row lists each check that failed, with
its fix and **Retry**, even on a Machine Desktop never onboarded. Helle and the Linear MCP
count too, though doctor passes them as optional: the row lists either one doctor finds
absent or not working, and a Linear login onboarding left unfinished. **Skip on this
Machine** on either step onboards it again with `--skip`, and every later onboarding of
that Machine skips it too.

### Connections

**Settings → Connections** shows GitLab, GitHub, Linear, Helle, Slack and Docker.
Each card names its account and the Machines that can reach it. The nav counts cards that need you.
**Details** lists each Machine's reading and fix, plus the workflows that declare the Connection.
The **With it** and **Without it** text comes from those declarations; a **needs** row says **Does not start**.
**Refresh** reads the Machines again after a login finishes.

When a Machine already has a GitLab login, **Use glab's login** reads its host and token through that host's channel.
Desktop keeps the token and gives it to the missing Machines on stdin.
It then reads each of them again: one that still reads no working login is counted as not given, with what it reads.
If no login is found, **Connect** opens the configured GitLab's token page with **Collie** and both scopes filled in.
Then choose **Paste from clipboard**. **Use another GitLab…** reveals the host setting.

GitHub's **Give to <machines>** reads the logged-in Machine's token and gives it to gh on each missing Machine's stdin.
Tokens never appear in command arguments, action events, or recorded shell output.
Without a reusable login, **Sign in on <machine>** opens `gh auth login --hostname github.com --web` in a terminal.
Install gh on a Machine that lacks it, then try again. Finish the login and refresh Connections.

Linear's **Set up on <machine>** onboards that Machine, adds its missing MCP, and opens the browser login.
It restores a previously skipped Linear step while preserving the Machine's other skipped steps.
The card shows each Machine's remembered team read-only. Renovate asks through Linear when that answer is unset.
Helle's **Connect** opens the existing paste flow.

Docker has no Connect button: each Machine reads its own registry logins from `~/.docker/config.json`
(or `DOCKER_CONFIG`), and **Details** shows per-Machine registry status. Where a login is missing or
expired, run `docker login <host>` there and refresh Connections. The host reads the file
without the Docker daemon or the network: a login whose password is a JWT, such as a 7-day
SSO-backed registry CLI password, reads **broken** once its `exp` has passed, naming each
expired registry, when it expired, and `docker login <host>`, so it is found on the host's
5-minute check before a Run pulls an image. A credential store or helper is listed and
trusted, since its secret is not in the file. No password or token is ever shown.

A check a Run runs that fails because a container registry refused its login (`unauthorized`,
`authentication required`, `no basic auth credentials`, `Go to … to get your CLI password`
and the like, from Docker or another container tool) raises a Docker
[Connection alert](#connection-alerts) naming the registry. In `release`, `tune-up` and the
delivering Workflows the Run parks at once as `login-missing`, spending no fix round and
starting no Heal: run `docker login <host>` on that Machine and resume it, and the checks run
again.

What only you can give is asked once, in **Connections**, and
never pasted on a command line. Desktop keeps the Flock's credentials in a file of Desktop's own,
`$XDG_CONFIG_HOME/collie-desktop/credentials` (`~/.config/collie-desktop/credentials`
unless that is set), readable by you alone and replaced whole on every save — the way glab,
gh and Helle already keep the same tokens on every Machine, so nothing has to be installed
for it. A Desktop that kept them in the Secret Service through `secret-tool` before has them
copied into that file the first time, where `secret-tool` is there. It keeps the GitLab token,
Helle's token, and your Slack sign-in. **Make one on GitLab** opens GitLab's token page with the
`api` and `write_repository` scopes filled in. Helle's URL is always
`https://helle.cego.dk` and is never asked for. Desktop takes a token only once GitLab
accepts it with those scopes, and gives it at once to glab on every Machine it reaches
(`glab auth login --hostname <host> --stdin`); Helle's goes to each Machine's
credentials file, owner-only, the same way. Every onboarding gets what is kept on its stdin (`--secrets-stdin`), so a second
Machine asks for neither. A Machine that lacks a credential Desktop holds is given it each
time it connects, the way its settings are synced, so one that was out of reach when a token
was renewed gets the new one when it is back. Desktop knows which Machine has which by a
fingerprint of what it gave each — the first 16 hex digits of its SHA-256, never the secret
— kept in `given.json` beside `flock-settings.json`; a give, a save or renewal that reached
the Machine, and an onboarding that ended ready all record one, and removing a Machine drops
its record. A Machine given the current one is not touched again. A step that needs one you have not given yet takes it
there and onboards again. Desktop asks GitLab when the token expires, at launch and when it
is saved, and warns above the board from 14 days before, where **Renew** opens Settings;
**Renew** there with a new one replaces it on every Machine.

That GitLab is one host for the whole Flock, `gitlab.cego.dk` unless you name another in
**Connections → GitLab → Use another GitLab…**, which is the Flock's `gitlab_host` setting below. It is the token
page Desktop opens, the GitLab a token is checked against and logged in to, and the
`--gitlab-host` every Machine is onboarded and doctored with, so each Machine's readiness
is that host's. A change applies at once, without a restart, and every Machine is doctored
again. It also forgets the GitLab token Desktop kept, since a token is made for one GitLab:
make a new one on the new host's page and save it. The GitLab host is given to every
Machine but never taken from one: an edit of `gitlab_host` on a Machine stays that
Machine's.

A Machine whose glab login is OAuth2 (glab records an `oauth2_expiry_date`) is renewed by its
host, without Desktop, every 5 minutes once 30 minutes or less are left, with glab's own
refresh. A token given in the environment (`GITLAB_TOKEN`, `GITLAB_ACCESS_TOKEN`,
`OAUTH_TOKEN`) or a personal access token is never renewed by Collie; when one expires or is
revoked, the host's check or the first forge call refused after its retry raises a
[Connection alert](#connection-alerts) with the login command. GitHub works the same way
without renewal.

#### Slack

**Slack** is you, signed in to Slack as yourself. Everything Collie posts in Slack, a
release's **Post for approval** and the notifications you keep on, is posted under your own
name and avatar. Collie has no bot, and nothing ever posts as one instead of you.
Slack adds its own attribution line under each message, reported as "Sent using Collie".
Collie cannot change or remove that line, and it never reads "Sent with Collie".

To sign in, open **Connections → Slack** and choose **Sign in to Slack**. Desktop ships the
shared **Collie** app's public client ID, so there is nothing to paste, and it never asks for
or keeps a client secret. Your browser opens Slack, which asks you to allow Collie to post as
you, read messages, search, and react as you. It requests `chat:write`, `channels:read`,
`groups:read`, `reactions:write`, `reactions:read`, `channels:history`, `groups:history`, and
`search:read`, with no bot scopes. Slack sends you back to `http://localhost:47328/slack/callback`, where
Desktop listens for five minutes, for that one sign-in. A cancelled sign-in, an answer for
another sign-in, a grant without `chat:write`, a bot token, or a token Slack says is someone
else's keeps nothing. Desktop then keeps the grant with its other credentials and hands the
whole grant, refresh token included, to every Machine's host, which keeps it as
`slack-user-grant.json` and writes `slack-user.env` from it; an unreachable Machine gets it
when it connects. An older host without that call is given `slack-user.env` alone. The
card reads **Posts as** you **in** your workspace. A grant missing these scopes asks you to
**sign in again** in Connections. Renewing an older grant cannot add permissions.

Each Machine reads `slack-user-grant.json` first and falls back to `slack-user.env`, both in `$XDG_CONFIG_HOME/collie/` (`~/.config/collie/` by default) and readable by their owner alone.
`slack-user.env` holds `SLACK_USER_TOKEN` (`xoxp-…`, or `xoxe.xoxp-…` when it rotates), `SLACK_USER_ID`, `SLACK_TEAM_ID`, and `SLACK_USER_SCOPES`.
Before it counts, the host asks Slack's `auth.test` who the token belongs to. Each Machine reads one of these:

- **absent**: there is neither file, or the grant records a sign-out. A Machine without it is still healthy in `collie doctor`.
  Where an older Collie left a bot token (`slack.env`, or `SLACK_BOT_TOKEN` in the host's
  environment), the reading says Collie no longer posts with it, and to sign in to Slack.
- **ok**: Slack names the same user and team as the file, and the token is not a bot's. The card reads, for example, **Posts as sam in Example Co**.
- **broken**: Slack refused the token (such as `token_expired` or `invalid_auth`), or the token belongs to another user or team, or it is a bot's. An expired token is renewed once first, so this reading means renewal did not help. The reading says which, and the fix is to sign in again to Slack in Desktop Settings › Connections.

Desktop never offers to copy it from another Machine.

Each Machine's host renews the access token, whether or not Desktop is open. It checks
every 5 minutes, starting when the host starts. Of the paired Machines that are live, the one
with the smallest installation id renews when an hour or less is left; the others wait until
25 minutes are left, so the first one's renewal normally reaches them before they need it.
A token found expired when it is used, such as after the Machine slept, is renewed then,
once, before the call fails. Every renewal goes to every live paired Machine, and two
Machines that connect again exchange grants and keep the newer one: a later sign-in beats an
earlier one, and within one sign-in the later renewal wins. When Slack refuses a refresh token
because another Machine already used it, the host asks the live Machines for a newer grant
and takes it instead of reporting Slack broken. Desktop no longer renews in the background:
before it lists your channels or gives a Machine its sign-in, it takes any newer grant a
Machine holds, so reconnecting never puts back an older one.

**Sign out** forgets the grant and tells every Machine, which keeps a dated sign-out in its
place and removes `slack-user.env`. The sign-out spreads to paired Machines like a renewal,
so a Machine that wakes later with the old grant does not bring it back, and it raises no
[Connection alert](#connection-alerts).

**Moving from the bot.** An older Collie posted notifications with a bot token you pasted
or gave as `SLACK_BOT_TOKEN`. Nothing reads it any more: until you sign in, Slack reads
**absent** and nothing is posted. Once you sign in, Desktop forgets the bot token it kept
and removes `slack.env` from every Machine, including one that reconnects later. That
removes local copies only: the token stays valid at Slack until a workspace admin removes the
bot. `collie onboard --secrets-stdin` given a `SLACK_BOT_TOKEN` writes nothing and says to
sign in. Your chosen channels are kept.

What moving from the bot changes:

- Slack does not notify you of your own message, so a notification posted as you does not ping
  you. Desktop's toast does.
- Notifications go to channels only. The sign-in has no scope to open a direct message, and a
  direct message to yourself would not notify you either. A person chosen before shows as
  **<id> (direct messages are no longer sent)**, and each notification is logged on its Run
  as not posted until you pick a channel.
- A channel only the bot was in no longer receives notifications; join it or pick another.
- A Machine set up without Desktop has no sign-in, so it posts no notifications, and its
  releases ask you to share the merge request by hand.

**Runs → Slack channel for approval requests** and **Notifications → Post notifications to**
offer the channels you are in, public and private. Those are the channels where a post as
you can succeed, so Collie needs no invitation there. They store the chosen channel's id in
`release.approval_channel` and `slack.notification_channel`. A value stored before that you
are not in remains **<value> (not checked)** and stays unchanged until you pick again. While
you are not signed in to Slack, both controls are disabled and point back to Connections.
Choose **Refresh Slack** after joining a channel. The Slack table's **Notifications** row
comes from the host's own declaration beside the workflows.

Each Machine's host posts the notification kinds you keep on about its own Runs.
Desktop can be closed; Desktop never posts these messages.
An empty destination or a Slack Connection that is not working sends nothing.
Each event is attempted once, including across host restarts; failed attempts are logged and do not fail the Run.
Toasts continue independently of Slack.

The limits: an access token lasts 12 hours. A Machine that only has `slack-user.env`, from an
older Desktop or host, has no refresh token and cannot renew until you sign in again or a paired
Machine gives it a grant. A refresh token lasts 30 days; if no Machine renewed for longer,
sign in again.
The app has no event subscriptions, Socket Mode or hosted relay; its one sign-in callback
is on this computer. Talking to Collie in Slack is not built.

Whoever owns the shared Collie app keeps PKCE on (`oauth_config.pkce_enabled`), the
redirect URL `http://localhost:47328/slack/callback`, and the three user scopes. Turning PKCE
on is one-way: it marks the app a public client, and only Slack support can turn it off.

#### Connection alerts

Each host checks all six Connections every 5 minutes, starting when it starts, and hears
at once from whatever meets a broken login: a Slack post, reaction or approval share, a forge
call still refused after its retry, a Helle claim, holder or release call answered 401 or
403, a Workflow reading a Connection, and a check refused by a container registry. A
[Connection alert](../CONTEXT.md) is raised when a Connection is:

- **broken** because of its login, token, scope or configuration: at once, including a login
  that expired while the host was stopped;
- **broken** because the service did not answer or the network failed: only on the second
  check in a row, so one dropped connection on waking raises nothing;
- **absent** after it read `ok` on that Machine, or when something tried to use it, such as a
  notification with `slack.notification_channel` set and no Slack sign-in.

A Connection you never set up raises nothing, and neither does signing out of Slack. A Slack
message Collie could not find for a review (**no Slack message found**, **2 messages mention
it**) is not a broken login and raises nothing.

An alert is seen everywhere at once: the banner above every Desktop page and the mark on
**Settings** (see [The control plane](#the-control-plane)), `collie board`'s alert strip, one
OS notification per episode with the request sound (`connection-broken`, which you can turn
off under **Notifications**), and a `decision` item in every live Herd's News, so native chat
and the Flock chat tell you. Each names the Connection, the cause and the fix; Desktop's banner
and OS notifications also name the Machine. An alert about Slack is never posted to Slack.

There is nothing to dismiss. As soon as the Connection reads `ok` again — renewed, given a
newer grant by a paired Machine, or logged in again by you — the banner, mark and strip go and
its unread News is superseded. Refreshing **Connections** or `collie connections` reads it at
once rather than at the next check. If it breaks again later, that is a new alert, notified
again.

### Settings

**Settings** is a page in the board's column, at a wide line length, and re-reads the
Flock's settings each time it opens. Scope is its structure, and a legend states each
scope's rule once:

- **Every Machine** holds every row but one: the Flock's settings, where the latest edit of
  a key wins, wherever it was made. It is laid out in groups, **Agents**, **Runs**,
  **Board**, **Chat** and **Notifications**. Agents is split into **Who does the work**,
  **What agents may do**, **Context and patience**, and **Advanced**, which is collapsed and
  holds `models.<harness>`, `agent_profile` and `claude_subagents`. Runs keeps **Release
  approvals** apart. Notifications groups its eleven switches by kind, **Needs you**,
  **Outcomes** and **Collie acted for you**, each group with a switch that turns all of it,
  above **Post notifications to**. Chat holds
  the Flock chat's **Machine rule** (`machine_rule`) and **Flock chat speaks first**
  (`flock_chat.proactive`) beside each Machine's **Native chat speaks first**
  (`proactive`), so every Desktop routes work the same way.
  Beside the Machine rule is your **Standing direction** (`standing_direction`): how you
  like to work, in your own words, up to 4,000 characters, which every chat is given with
  each message. It is shared like the rest, and a Run's agent cannot set it.
- **This computer** is **Zoom** and **Record timing**, under Board, marked **This computer**
  and saved on this computer, since monitors differ between computers. The Flock chat's harness, model,
  effort and width stay this computer's too, but have no rows here: they are chosen beside
  its message box ([The Flock chat](#the-flock-chat)).
- **Each Machine's own** is a read-only table: the Machine and where it is, its settings
  sync state, `projects.root`, `chat_harness`, harnesses found, and remembered answers such
  as `linear.team` and `gitlab.assignee`. Change these with `collie settings set` on that Machine.
  Every agent runs on core. When core loses an agent (`hc server stop`, a reboot), the
  host starts each agent of a running Run again in its recorded conversation; one stopped
  mid-step is told to carry on. Explicitly ended agents stay ended. `worktrees_directory`
  is each Machine's own too: where new checkouts go, `~/.collie/worktrees` unless set.

  A value never configured says **Not set**, and a `projects.root` the Machine does not
  report says **Not reported**. A Machine out of reach keeps its last values
  and says when they were read, including after Desktop reopens. A host without this read
  says **Not known** and names its Collie version; its paired link and board keep working.

A nav at the left shows one section at a time: Agents, Runs, Board, Chat, Notifications and
Connections, then Each Machine's own and About under **Elsewhere**, each group with how many
of its settings you set. The nav narrows when the page is under 1000 points wide and moves
above the settings under 680, as with the Flock chat docked in a small window; a row's control
then goes under its words. A section's heading says "2 set by you · 18 in all"; with **Only what
is set** on and none set, it says nothing in it is set. A dot marks a row you set. The search
at the top of the nav runs over every setting's name, key and description in every section,
and says "2 settings match “quiet”", or "No setting matches" with **Clear the search**.
The page's top says how the Flock's settings sync: "In sync with all 4 Machines", "In sync with
3 of 4 · old-mini out of reach", or "Showing the Flock's settings as last read" while they
cannot be read. In sync, that is one grey line. When something stops the sync, a panel under
it says what in one sentence. A key in the Flock's settings that Collie has retired
(`agent_sessions`, `inline_plan`, `slice_path`) makes every Machine refuse the settings, so
the panel names it and offers **Remove <key>**, then **Undo**, which puts the same entry back.
A key this Desktop doesn't know but Collie hasn't retired may be a newer Collie's, so the panel
names it and says to update this Desktop, with nothing to remove. Otherwise it gives the first
Machine's reason as that Machine sent it. **What the Machines reported** folds away each
Machine's report and **Try the sync now**, which runs Sync now on every live Machine. The
Machines page shows the same panel once, under its top line. While the panel is there, the
cards leave out the settings problem and the page's main button leaves settings to the panel.

Under **Agents › Who does the work**, harness, model, and effort use the Flock chat's
pickers. Settings merges the catalogues read on your Machines. Each model and effort says
how many Machines offer it. An out-of-reach Machine contributes its last catalogue held
by Desktop; a Machine never read contributes only to the total and is named as not read yet.
The section gives the oldest reachable reading and names older readings held for Machines out of reach.
Models from **Collie's table** say why that harness's list could not be read. Models added
under **Advanced**, in `models.<harness>`, are marked as additions.

Pick a model to see only its reported efforts. Changing model clears an effort the new
model doesn't support. Changing harness clears the effort and selects that harness's
default model. Harness, model, and effort are validated and saved together, leaving fallbacks
alone. Each connected Machine gets them in one settings update.
The Flock chat's own choice stays in its composer on this computer.

**Fall back to** is an ordered list. Add a harness or model from the same model menu, move
an entry up or down, or remove it. Each entry shows its Subscription's usage across the
Flock, where Collie reads one. The first entry with usage left runs the step; an empty list
waits for the reset. These controls write the existing `harness`, `model`, `effort`, and
`fallbacks` settings.

Each setting has a plain name, a sentence or two on what it changes (what 0 or unset means
where that matters), a control that fits it, and the same refusals as the CLI. Its config key,
its default and its last edit wait behind its **Details**. A choice of six options or fewer is a row of radio buttons, so
every option shows; a boolean is a switch; a number carries its unit in its field; JSON, the
Machine rule and the Standing direction are typed over several lines. Durations — `quiet_ms`, `idle_close_ms`,
`handoff_timeout_ms` and `board_quiet_ms` — are shown and typed in minutes, decimals where a
value is not a whole number of them, and still stored in milliseconds, so `config.json` and
`collie settings` are unchanged. A choice or a switch is saved when it changes; text is saved
on **Set**, Enter, or Ctrl+Enter over several lines, and Esc puts it back. **Reset**,
shown only while a setting is set, unsets it. A refusal is said on the row itself,
never in a toast, and the field is marked invalid. What a value brings about is stated
there and never asked to be confirmed: bypassing tool permissions, compaction or the quiet
nudge at 0, a Pi model not written provider/model, and another GitLab host, which forgets
the token.

A set row's Details say whose edit it is: "Last edit: vm-build · 28 Oct, 09:05", and an
unset row's say "Not set: uses the default". After a save it says
how far the edit reached, after a fresh exchange with connected Machines: "Given to all 4 Machines", or
"Given to 3 of 4 · old-mini gets it when it connects". While the Flock's settings cannot be
read, an edit to them is not sent, and the row says "Not set: the Flock's settings could not
be read"; Zoom is still saved. A malformed settings file is kept without overwriting it;
repair it and restart Desktop to read it again. A Machine that has not exchanged settings
yet stays behind. Zoom and Record timing say "Saved on this computer".

A Desktop from before kept the Machine rule and whether the Flock chat speaks first as its
own. The first start of this one carries each into the Flock's settings once, as an edit
from Desktop at that moment, where the Flock has none yet, and then drops its own copy. A
Flock chat left speaking first, the default, carries nothing.

The groups, names, descriptions and units live with each key in the one list of settings
(`src/settings.ts`) that `collie settings` reads too, so a new setting shows up in both,
except Zoom's and Record timing's, which are in `DESKTOP_SETTINGS` (`desktop/src/shared/flock-settings.ts`). Desktop keeps the Flock's in
`flock-settings.json` beside its chat, and gives them to every Machine through that
Machine's host, never by editing a file over SSH. A Machine is synced each time it
connects and after every edit in Settings, so one out of reach gets an edit when it is
back, the way upgrades reach it. An edit on one Machine's own settings counts the same. Paired hosts share edits when their link comes up and after a local edit, even
with Desktop closed. Desktop also takes edits when it sees a Machine or Settings opens.
Each key is decided by whichever edit was made last, wherever it was made
([ADR-0043](adr/0043-a-shared-setting-is-its-latest-edit.md)); on the first sync a key set
on one Machine only is taken from it, and a key set differently on several takes the latest,
with the row's Details saying "Taken from vm-gpu over a different value at the first sync" until the
key is next edited. A Machine on a Collie from before a key was added refuses the Flock's
settings until it is upgraded, and Machines says it is behind on settings. A value a Machine holds that
its setting refuses, written into its file by hand, is not taken. What stays each Machine's own
is everything else in its `config.json`: remembered answers such as `linear.team` and
`gitlab.assignee`, `chat_harness`, and `projects.root`, which is a path on that Machine.

Your user Layer is shared the same way
([ADR-0061](adr/0061-a-users-definitions-are-the-flocks.md)).
Every file directly in `~/.collie/user/workflows/` and `~/.collie/user/personas/` is a
**shared definition**: a module, its Markdown, a helper, a Persona. Each file is decided by
whichever edit of it was made last, by a Collie command or in your editor. A file's edit is
its bytes, as they are, at its modification time. Removing a file is an edit too, so a fork you delete on
one Machine is deleted on the others. Paired hosts sync them when their link comes up and
whenever a file in either directory changes, with Desktop closed. What stays each Machine's
own is the toolchain Collie provisions to typecheck modules (`package.json`, `tsconfig.json`,
`collie.d.ts`, `bun.lock` and `node_modules/`), any subdirectory, a hidden file or one ending
in `~` (an editor's swap and backup files), a symbolic link or anything reached through
one, and the project and shipped Layers. Before a sync replaces or removes a file that
differs, the host keeps it as `~/.collie/user/replaced/<time of its edit>/<workflows or personas>/<name>` and logs
it. So when two Machines edit one file between syncs, the edit that lost is still on disk.
Nothing prunes `replaced/`. A file's modification time is its edit's time, so a copy
that keeps an old one, such as `cp -p` from `replaced/` or a `git checkout`, loses to any
later edit elsewhere. Touch it to make it the latest.

Paired hosts also bring an older release to the newer one's version when their link
comes up, without Desktop. A development checkout neither upgrades nor is upgraded.
`collie machine list` names an upgrade failure; the next link-up tries it again.

**Zoom**, under **Board** and for **This computer only**, is how large Desktop draws: 80%,
90%, 100%, 110%, 125% or 150%, where 100% is the size of the other apps on the same monitor.
A change applies at once to every Desktop window, the popped-out Flock chat included.
Desktop is drawn through XWayland, which renders it at one whole-number scale on every
monitor, so on Hyprland Desktop reads the scale of the monitor holding each window from
`hyprctl -j` and corrects for it with Chromium's own page zoom, again whenever a window
moves, resizes or takes focus: moving one to another monitor resizes it, and text stays sharp
([ADR-0047](adr/0047-desktop-draws-at-its-monitors-own-scale.md)). Beside Zoom, Settings says how the
board's window is drawn — "Drawn at 1.5× on DP-1 (3840×2160, Hyprland scale 1.5). Rendered
at 2×, so zoom 75% × your 100%." — and says so where the window's pixel ratio is not what
that zoom should give. Where Desktop cannot read the monitor's scale, as on another
compositor or an X11 session, it says the scale is not known and why, and Zoom alone applies.

**Record timing**, under **Board** and off by default, appends each record open's timing
marks to `record-timing.log` in Desktop's state directory: `record:click`, `record:mounted`,
`record:frame` and `record:usable`, one JSON line each with the card and the time. Desktop
sets the same marks as User Timing marks either way ([Measuring a record
open](internals.md#measuring-a-record-open)). It also logs Desktop's launch, its first usable
board, a terminal key and its echo, a chat chunk and its draw, and each frame of a scroll
(`desktop/README.md`, Desktop's marks).

**Settings** also holds **Collie**: every setting `collie settings list` prints — each default a
Run reads, `proactive`, the extra `models.<harness>` and each `notifications.<kind>` — with
a control that fits it (a choice, a number, a switch, or text), its default beside it, and
the same refusals as the CLI. Both read one list of settings (`src/settings.ts`), so a new
setting shows up in both. These are the Flock's: Desktop keeps them in
`flock-settings.json` beside its chat, and gives them to every Machine through that
Machine's host, never by editing a file over SSH. A Machine is synced each time it
connects and after every edit in Settings, so one out of reach gets an edit when it is
back, the way upgrades reach it. An edit on one Machine's own settings counts the same. Paired hosts share edits when their link comes up and after a local edit, even
with Desktop closed. Desktop also takes edits when it sees a Machine or Settings opens.
Each key is decided by whichever edit was made last, wherever it was made
([ADR-0043](adr/0043-a-shared-setting-is-its-latest-edit.md)); on the first sync a key set
on one Machine only is taken from it, and a key set differently on several takes the latest,
with Settings saying beside it which Machine that came from. What stays each Machine's own
is everything else in its `config.json`: remembered answers such as `linear.team` and
`gitlab.assignee`, `chat_harness`, and `projects.root`, which is a path on that Machine.

Helle makes tokens only in Slack, so its step walks you there: **Open Slack** opens the
Slack app, or Slack on the web where the app does not open; run `/helle token` (the copy
button puts it on the clipboard); press **Create new token** and label it, for example
"Collie"; and paste the token. Desktop asks Helle's `/api/v1/me` about it at once and says
whose it is, or that Helle refused it, and keeps nothing until Helle accepts it. **Skip on
this Machine** stays there for a Machine that goes without Helle.

The Claude login is each Machine's own. **Log in** on that step runs `claude auth login`
on the Machine with `$BROWSER` set to a shim Desktop reads, because Claude Code hands its
browser the URL with its callback port and prints only a paste-code URL. Desktop forwards
that port over the Machine's shared SSH connection and opens the URL in your browser, so approving there
finishes the login on the Machine; the printed URL and a code field are the fallback, for
a browser that cannot reach the callback. Linear's login, which `collie onboard` streams
with its port, is forwarded and opened the same way. Desktop then onboards the Machine
again.

**Remove** runs `collie machine forget`, removing the Machine from core and Pairing.
It closes Desktop's connection and drops its saved board. It stops no host, Run or
terminal there, and never uninstalls Collie. This computer has no Remove.

Click a card to select it; clicking it again keeps it selected. Double-click a card, or press
its name, to open its record, which selects the card too and follows its Run on its host for
as long as it is open. A click or double-click on one of a card's buttons does only what that
button does, and a card whose Machine dropped can be selected but not opened. A click on the
board's own area below the header, between cards or on a section heading, lets the selected
card go.

The record takes the board's place in its column, under the header bar and beside the Flock
chat, so you can ask the chat about the Run you are reading while its diff has the column's
whole width — the window's, with the chat collapsed or popped out. What you read is
centred in one of three columns: Plan, Review and Merge request, like Settings and
Machines, in a reading column of about 80 characters; Evidence and Log in a wider one, with
room for a 120-column log line; and Diff and Terminal across the full width. The page's
header, the record's banner and its tabs sit in the reading column on every tab, so they do
not move as you switch, and a narrower window shrinks each column inside the page's margin
rather than scrolling sideways. The record's back button
returns to the record of the Task it was opened from, if any, and then to the board, which was never taken down: it comes back scrolled where you left it,
its sections open or closed as they were, and the card still selected.

A record outlives its Machine's connection. Desktop renews all three channels when any bridge
exits or its socket or RPC transport fails, even while the board is readable, with reconnect
backoff capped at 60 seconds. When that connection is renewed — it dropped,
**Sync now** reopened it, or Desktop upgraded the Machine — the record keeps what it showed,
says above it what the board says of that Machine ("vm-mk is out of reach; showing what it
last said", with the reason, or "vm-mk is reconnecting"), and carries on by itself once the
Machine is back. A record opened before its Machine connects fills in once it does. An
action cut off before its reply reports an unknown outcome: it may already have been applied.
It is not automatically replayed on the next connection. **Try again** sends the action under
the same request, so it is done once. In Flock chat, an unconfirmed `collie_do` returns
`Request: <batch id>`; inspect the result and reuse that id as `request_id` with the same actions
for an explicit retry. Read failures name the connection problem; upgrade advice requires
an incompatible protocol or an unknown operation response.

Nothing in the window needs a restart. The board, a record, Settings, the credentials
warning, update news and the chat's turn indicator each keep what they last showed when the
stream behind them fails for any other reason — a host stopped, a refusal, Desktop's own
main process — and say above it, as a warning, what went wrong and when they try again:
after 1 s, then twice as long each time it fails again, up to a minute, and at once again
after anything arrives. **Retry now** tries every one of them at once. A Flock chat that
could not start, say before you logged in to Claude, starts again on your next message.

The record is one of Desktop's **pages**, with **Settings** and **Machines**: each takes the
board's column in the same way, one at a time, so opening Settings with a record open replaces
the record, and back always returns to the board. Opening a page moves focus to its back
button, except that Go to pane leaves it in the pane, and back returns focus to where it was. The header's Settings and Machines buttons
each open their page and show as pressed while it is open; pressed again, they return to the
board.

**Escape** backs out one level: an open dialog, menu or popover closes first, then the
open page, and with no page open Escape lets the selected card go, wherever the focus is in
the window. Escape typed in a field, such as the Log search, stays with the field.

In an open record, `[` and `]` move to the previous and next tab, passing over Agents and
stopping at the first and last, and on the diff `j` and `k` move to the next and previous file:
its header scrolls to the top and the tree highlights it, as a click on its row does, without
opening or closing it. The keys go by the character typed, so `[` and `]` typed with Alt or
AltGr, as on Nordic layouts, work too, while Ctrl or Meta with them, or an uppercase `J` or
`K`, does nothing. They also do nothing while focus is in a field, a Review comment box
included; while a dialog, menu or popover is open; on Agents, whose pane takes the keys;
and while focus is elsewhere in the window, such as the Flock chat.

Until its details arrive, a record shows a row of placeholder tabs and a placeholder body;
a Run whose details are not on its Machine says so, and a Machine out of reach shows its
banner. A card's record is its Task's page, which opens on **Overview** unless the board asked for a
tab or a jump chose one, or the Task is in Planning: then **Plan & chat** leads the tabs, Overview
second, and the page opens on it; a Run's record opened outside a Task opens on **Flow** where the host
supplies one. The page has six tabs, in order: **Overview**; **Plan & chat**, the Task chat beside
the plan panel; **Flow**; **Review & test**, the workspace that says whether the Task is ready to ship (below), with a
switch between the review and the diff where the Run has both; **Evidence**, with **Artefacts** and **Log** folded
under it; and **Agents**, the live pane. A tab with nothing to show is left out: a queued Task
has only Overview and Plan & chat, an ended Task with no live agent has no Agents, and a Run with no checks, files, artefacts
or log has no Evidence. A tab
asked for by an older name opens where it went: Summary and a merge request's tab on Overview
with that fold open, Diff on Review & test, Artefacts and Log on Evidence with that fold open,
Terminal on Agents, and Facts on Overview with **Details** open. Every fold opens in place and
stays open across tabs and the Task's Runs while the Task is open.

The header gives the Task's state, its title, its next move as one button, **Steer…** while
the Task works outside Planning, **Details**, and a menu with the card menu's actions; an
archived Task, read only, shows none of them. Below the title, a line names its Phase, its
Project, its Machine where it is not this computer, and "Run N of M", which opens **Flow** where
the record has one.

**Overview** puts what needs you first: each open decision with the Workflow, Run, Machine and
agent it comes from, answered in place as the question dialog answers it. Then **Now**: how
the Task stands, its Flow strip, which opens **Flow**, and one line saying how many of its
checks are proved by each check's latest attempt and naming those that are not, which opens
**Evidence**. Then its **Changes**, each merge
request once by its repository and number, with every Run that opened it, pushed to it or was
pointed at it, each choosing that Run: on its Overview with that merge request's fold open where the Run records just one, and on its first tab where it records none or several. Under each, a fold holds the merge request's own panel from this Run's record. Where its host keeps the push ledger, each Run says what it did there:
"opened" or "pushed" with the number of heads it pushed, "no change", or "pushes not recorded"
for a Run from before the ledger, and a superseded Run is marked "superseded by Run N" beside
it, the Task's older Runs being read in for that without asking; an older host's Runs say
"opened" or "targeted", and a bare number whose repository is not recorded left on its own Run. Then the goal and **Done when** from the Task's current
spec, or the instruction the Task was queued with, quietly; its **Evidence**, every artefact its Runs hold, each named with its kind, revision, Run and
Machine and opening that Run's **Evidence** with **Artefacts** open and it chosen; and its **Reviews**, every reviewer's report and the synthesis apart, each with its
verdict, findings, the revision it recorded (never the merge request's current head) and its
merge request, opening that Run's **Review & test**. Under a report, each finding its reviewer placed
on a file and line of a merge request at a recorded head opens straight in that Run's Diff
there, as its **Review & test** tab does, and **Back** returns to it on the Overview.
Last come its folds: **Summary**; **Activity**, each entry linking the Run it came from, with
the composer that posts to the Task; "Task chat and N agents", whose agents each open their own
pane on **Agents**; and "N earlier Runs", the Task's other Runs. When a Run's evidence, the
Task's Runs or its changes cannot be read, its
**Retry** reads that source again and nothing else. **Back** returns to the record before,
with the tab, the artefact and the control you left it from. An answer goes to the Run and
decision it was given on, and one another actor gave first stays on its question saying
what was settled while the others stay answerable. Above the title, the Task's Project and
the Task name the record: the Project opens its board, the Task returns to the Overview.
A Run opened from the Overview or from Activity keeps the Task. The **Summary** fold gives the
Run's status; why it needs attention, in the board's words, unless nothing needs it; its
outcome — what kind it is, what it still has to prove, what is in its way, what to do next
and what it delivered; and the Inputs it was given, each with whether it was given or inferred. A section
with nothing to say is left out. Each tab keeps its place while the record is open: switching
back to one brings it back as you left it, with what you had opened or searched for, and
scrolled where you left it, waiting for it to grow if it is still filling in; a tab's first
visit starts at the top. A video on Evidence plays only while the tab is shown: it pauses when
you leave, and one still being read then waits for Play. A jump to a finding lands on its
target instead. Closing the record, or opening another Task's, forgets every place.
Switching Runs in the same Task resets those tabs but keeps the Flow and its selection.

Where the Task keeps no spec, the record's **Plan & chat** tab renders its Run's plan, read whole from the host where it is longer than the
details carry, and lists the tickets, each expanding
in place, read from the host when first opened. Where the spec has two headings or more, a
contents list above it names those of levels 1 to 3, and pressing one scrolls its heading to
the top; it follows the spec as the agent rewrites it. Above the tickets, "N of M tickets
done" says how far the plan is, beside **Expand all**, which opens every ticket, and
**Collapse all**, which closes them. A ticket is ticked when every checkbox in
it is checked, or when a succeeded Run built from that plan finished it: its slice landed, a
step was named after it, or a whole-plan build of its repository finished after it was written. A failed or stopped
Run ticks nothing. A link from one plan file to another opens
that file at the top of the tab and scrolls it into view. **Review** renders the review, read whole the same way, and lists its findings; a
`file:line` in a finding or anywhere in rendered markdown opens
**Diff** at that line, or a read-only view of the file from the Run's checkout where no
hunk shows it, scrolled into view; a finding with a file and no line scrolls that file's diff
to the top and holds it highlighted in the tree, as a click on its row does. A finding its
reviewer placed on a merge request's revision instead opens that merge request's diff at the
head the reviewer read, with its lines selected on the side they were recorded on (old for
a deleted line), even after later pushes; Back returns to the finding. When that revision's
patch is refused, or the file is not in it, the tab says where the finding was recorded
(revision, file, side and lines) and shows its quote, and never shows the line as it is now. **Diff** is the Run's branch against its merge base — live while the Run
works, final after — as a file tree beside each file's diff, unified or side by side. **Wrap long lines** wraps
each open diff's long lines instead of scrolling them sideways, and **Expand all** and
**Collapse all** open or close every file in the diff, big and binary ones included; a file
that arrives in a live diff afterwards opens or not by the usual rule. Side by side, Wrap
long lines and each file's open or closed state are kept as you left them while the record
is open. Each file's row in the tree says whether it was added (A), deleted (D) or modified (M),
its `+N −M` lines or "binary", and how many Review comment drafts you have on it. A chain
of folders that each hold only one folder is one row, such as `modules/nimbus/runtime`, and
splits again where the diff gains a file part-way along it. Hovering a row shows its full
path, and a file's also its status and counts. The tree starts 320px wide; drag the edge
between it and the diffs, or focus that edge and press ← or →, to make it wider or narrower,
from 192px up to 40% of the tab. Desktop keeps the width you chose for every record until it
restarts, and a tab too narrow for it draws the tree narrower until it widens again. Rows deeper than four folders are
indented no further. The tree never scrolls sideways: a name too long for its row ends in an ellipsis, and a row too narrow for both its
name and its `+N −M` counts keeps the name's room and leaves the counts out. The status mark,
the viewed tick and the draft count always show. A filter
above the tree keeps only the files whose path contains what you type, ignoring case, with
their folders shown open, and says "No file matches" when none does; it narrows the tree
only, so every diff stays drawn, and merges what it leaves the same way; clearing it brings
back the folders as you had them.
The tree stays beside the diffs as you scroll,
highlights the file being read, scrolls itself to keep that file's row in view, and opens
the folder it is in; a click in the tree, or a finding's jump, highlights its file at once,
until you next scroll. The diffs are drawn in the tree's order with `@pierre/diffs` in the github-light
and github-dark colours as Desktop's theme follows. A file is read from the host when
it is opened, holding a placeholder about as tall as its changed lines until it is drawn, and again when the Run changes how many lines it adds or removes, with no
line cap; a file with more than
500 changed lines, or a binary one, starts collapsed. Each file's header has a **Viewed**
checkbox: ticking it collapses the file, unticking leaves it as it is, and the tree shows a
tick on its row and "N of M viewed" beside the file count. A file the Run changes again — its
added or removed lines, its status, or the base the diff is against — loses its tick, and
stays as it was rather than opening by itself. **Evidence** shows the Run's
checks as a table, under "Checks · N of M proved": one group per check name, in the order the
checks first ran, its newest attempt leading and the earlier ones folded under "N earlier
attempts". Each attempt's row gives its result (pass, fail or unstable), what it was expected to
do (pass or fail), its exit code, who ran it (an agent or Collie), when, and its Step. A check is
**proved** when its newest attempt did what it was expected to: passed where it was expected to
pass, or failed where it was expected to fail; an unstable attempt never proves it, and an
earlier attempt counts for nothing. Opening a row reads that attempt's output in its terminal
colours. **Review & test** lists only the checks that are not proved, in the same rows, or says
"Every check is proved.", and folds every check behind **All checks**, the same table as
Evidence; a Run with checks has Review & test even with no review or diff. Then every web
link the Run's Outputs, handoffs, review and findings name, as a card: a Claude artifact
by the title its link was given, the merge request with its state, its pipelines with the head pipeline's
status, and any other pipeline with the status GitLab gives it where `glab` is signed in to
its host, or a GitHub Actions run with its conclusion where `gh` is; its screenshots as a
gallery, a `before` beside its `after` where their names pair them, twelve to a page; its
videos, read and played when asked; its HTML reports, such as Lighthouse, in a sandboxed
frame that runs their scripts in an origin of their own, which may neither load anything
from the network nor navigate away; the logs and files it kept, each read when opened and
searchable; and its metrics as a table, under "This Run has kept no evidence yet." where it
has none of the rest. A report that keeps its attachments in files beside
it shows without them. **Log**
follows the end of the Run's log as it is written, with a search that keeps only the lines
that match; it says "The log is empty so far." before the Run has logged anything, and "No
line matches <search>." when the search keeps none. **Full log** reads the whole file
on request. Each Step run starts with `── <title> ──`, with its item or round after
the title where present; recovery does not write that start again. **Merge request** (**Pull request** for one on GitHub) shows what the host's
merge watch last read — title, state, pipeline or checks, approvals and comments — with
Open in browser. The header's **Details** opens the Task's Details drawer, the same one the
board's card menu opens (below), on the record's Run. There is no Facts
tab any more: a link or a remembered tab that names `facts` opens the Task with Details open. Markdown is rendered with
Comark: tables, Shiki-highlighted code and mermaid diagrams, with anything that could run
and every inline style removed, because agents write it. The view's own policy lets nothing
on a page load from the network, and nothing may move Desktop's window off its own page;
rendered markdown is kept inside its own box. A web link in it opens in your browser, never
in Desktop.

On the **Plan & chat** tab you can write a Review comment on what you read: select text in the spec,
in an expanded ticket or in a plan file a link opened, and a comment box with **Comment**
opens at the top of the tab. On
the **Diff** tab, select a line or a range of lines on either side, unified or side by
side, or press the gutter's button beside a line, and the comment opens under those lines;
once added it stays drawn there, where you can edit or remove it too. Each
comment is a draft that Desktop keeps for that Run while it runs, through tab switches and
closing the record, and sends to no host until you send it. A draft is one of three kinds,
chosen in the box: **Comment** says what should change; **Suggest replacement** gives the
text that should stand instead; **Delete** marks the text for deletion, with a reason if
you give one. The box stays open until you save it, cancel it, press Escape or leave the
tab. The list names each draft's kind. Desktop never applies a replacement or a deletion
itself: they go to the agent like a comment. The Diff tab's viewed ticks are
kept the same way, until Desktop quits, and no host is told of them.

The merge request tab's **Diff** shows that merge request's own diff at the head its panel
shows, read from GitLab or GitHub when you press it and never by the board. GitLab's is the
merge request's version at that head, with its base; GitHub's compares the pull request's
pinned commits, and is refused when it is not the pull request's own diff. Each read first
checks the Machine's `glab` or `gh` login again, so after a new login the diff is read as
that login, and one without access to the project is refused rather than shown what an
earlier login read. A rename, a new
file or a binary is drawn as git writes it, and a file or a version the forge leaves out (too
large, collapsed, or past its file limit) says so. The Diff tab then switches between
**Branch patch**, the Run's own diff, and the merge request at its head. Each keeps its own
viewed ticks and drafts, and a draft on a merge request is drawn only on the head it was
written on. While a Run has drafts, the
Plan & chat tab and Review & test's diff show them in one list, where you can edit or remove each, choose who
gets them — **The planner** for plan comments, otherwise **The agent at work** (the agent whose step is active, else the
builder), a role the Run has a live agent in, or one of its live agents, labelled as the
Agents tab labels them; a Run on a Machine whose Collie predates addressed deliveries
(board protocol 3, or a saved board) offers only its live agents, with the planner first
for plan comments and otherwise its live builder —
and **Send**. While the Task is in Planning, **The Task chat** is listed first and chosen: Send
gives it every draft as one message (`task_chat` with `text`), the same message a builder
would get, and starts the chat if none is live. Only a Machine whose board says its Collie
takes that text (`taskChatText`) lists the Task chat; an older one lists the other recipients
only, and so does one that refused that text once, until its next board. While the Task chat is taking them, that Task's Send waits, and what it answered is said
on that Task's record only. Your explicit recipient choice takes precedence. Plan comments ask for revision
without answering the Run's next-choice menu. The line it leaves says whether the agent was
seen to take it, or whether the message is queued durably until the agent is idle.
Queued acceptance clears the sent drafts: the host keeps their exact words and submits
them when supported, including while a planner waits at its menu. Every draft goes as one message, word
for word, each item naming the plan file, or `path:line` with `(as it was)` for removed
lines and, on a merge request's diff, that merge request and head, quoting what you selected and giving your words,
"Replace it with:" and the replacement, or "Delete this." and your reason. Where the Task has
more than one merge request, a draft on a merge request's diff says which one, as
"on !609", in the box, the list and the message; with one, nothing is added;
one the agent would see as more than 3 lines or 700 characters arrives as a file in the Run,
under a line saying it is from the human in Desktop. Only the drafts that were sent are
cleared; if the host refuses, its words are shown and every draft is kept, as is one you
edited while it was sending. A successful **Try again** clears the original sent drafts
and keeps any later edits. With no live agent on a Run whose host offers a follow-up it can start
now — asked once the tray has drafts, and again when the Run's status changes, so a Workflow
that declares none or work already disposed does not count — the only choice is **A follow-up Run**, and its button is **Send back with N comments…**: it opens
**Send back to the builder**, a note Desktop drafts and you edit. The note names each Check
whose newest attempt is not what it should be, gives each draft as one line, and lists the
Task's acceptance criteria no human has ticked. **Send back** starts one follow-up Run on the
same branch, its text the note followed by the drafts as one message, as above. The drafts
are cleared once the follow-up has started; if the host refuses, its words are shown in the
form and every draft is kept. With no live agent and no follow-up offered, Send is disabled
and the list says nobody is live on the Run to take them. Desktop never edits the plan: the
agent does, and the Plan & chat tab shows its rewrite. An agent sends the same kind of message with
`collie run steer --to`.

In **Review & test**, **Findings** shows evidence, basis, suggestion and the current status,
aligned to the record's left edge. Tick the findings to include and use a many-offer button
(**Implement selected** or **Improve**) to start one Run. A suggested fix starts checked, as
does a blocking finding without a suggestion. Beside each actionable finding, single-finding
offers (**Investigate further**, **Plan this**) act on that row's ID alone, independent of
the checkboxes; an unavailable offer stays disabled with its reason. Settled findings leave
the selection and hide row actions. **Dismiss** needs a reason. **Reopen** restores the
original judgement. A taken finding links to its child. Older Machines still show text and
location links without unsupported actions. A settled card waits while actionable findings
have an eligible many offer. Clearing the last one (by taking or dismissing) releases that
hold, and any outstanding merge request or plan still counts.

**Review & test** puts what says whether the Task is ready to ship beside its diff, from the
top. The **Gate** says one fact a line, each with where it comes from: the merge request's
pipeline at its head ("Pipeline passed on !7"), "N of M Checks proved, by Collie", the newest
review from the Task's Runs (its verdict, findings and open findings, and the Run that wrote
it), and, where a Stage Run registered a `stage` link, "Staged on <name> · open", which opens
it, with that Run's state. Then **Acceptance criteria**, the Task's tickets' criteria under "N
of M checked". Only a human's tick, from the CLI, the board or Desktop, counts and checks its
box; an agent's tick reads "<agent> says met" with its time, and every tick says who and when.
Ticking or unticking a box records one `criterion_tick` act as you; a Check never ticks a
criterion. Then the Checks not proved, as above, the diff and its drafts, and the action bar:
**Send back…**, and **Stage** and **Release…** where the Run offers them. **Release…** asks
first, naming every criterion no human ticked and every Check not proved; it is a warning, not
a gate, and its button still releases. A host
that sends no criteria or stage link leaves those parts out and draws the rest. Narrower than
1400 points, the same parts stack in the same order and scroll as one, the gate and criteria above the diff.

The plan is read at a reading width, centred beside its list of files. **Raw**, beside
**Rendered** above the file, shows the open file's markdown source instead, and stays chosen
while the Task is open, on any of its Runs; comments are written on the rendered file. Sending
comments on the plan a Run shows marks the delivery, and the host keeps the plan's files as they
were sent, on the Run whose plan it is: the Run itself, or the planning Run whose plan another
Run was started from, while that plan is still the one in that Run's directory; a plan from
elsewhere is no Run's, and its sends are not recorded. From then on a line at the head of the tab says "Sent 24 Oct, 11:22 by mk
· 2 files changed", the file list marks each file new, revised or removed since, listing too any
file beside the spec and tickets that changed (an image among them opens as the image), and a revised file opens with what changed
above it: each section's heading, then its added lines with `+` and removed lines with `-`, as
a Task spec's revisions are compared. Where the host compared only the start of a large file,
the comparison says so. Only the latest send is shown, and with none the tab is unchanged.
Comments on another Run's plan, sent with a change's, do not mark the delivery.

A comment box names where its words go before you send them. **Private draft** is the
default and works as above. On a merge request's diff, **Thread** posts the words as a
thread on those lines, as the Machine's forge login, once the merge request's threads were
read and that login may start one. Lines the merge request's patch doesn't have can't take
a thread, and the box says so and keeps your words. A thread that the forge refused, or
whose answer was lost, stays under its lines saying why, with **Post again** and
**Discard**. Post again sends it under the same key, so the forge gets it once. Each thread
shows **Reply**, and **Resolve** or **Reopen**, only where your login may use them, and says
each result once. Where the record has a Task, **Task post** posts the words on the Task's
Activity with the lines they are about. It never carries your private drafts.

On a Task, your private drafts go together from whichever of its Runs you send them. Plan
drafts on a source Run you opened from Task Evidence, and drafts on a merge request's
lines, are listed and sent with the open Run's own drafts. A plan draft from another Run is
named "in the plan of Run" with that Run, and only the recipient's own plan is asked to be
revised. A draft on a Run's own branch patch stays with that Run. Before you send, the list
names the agent and the Run the message goes to. The drafts are cleared from every Run
only once the host takes the message. If it fails, they all stay, and you can pick another
recipient.

Every link you press in Desktop opens in your default browser, as `xdg-settings get
default-web-browser` names it, where you are already signed in. Chrome, Chromium, Brave,
Edge and Vivaldi are started with `--app=<url>`, so the page gets a window of its own;
any other browser, Firefox included, opens it as an ordinary tab.

Every Machine's host is reached the same way: by running
`collie bridge --as desktop --client <this computer>` in your shell's environment, here
with the one Desktop took at start and elsewhere in a login shell, as a channel on that
machine's shared SSH connection, so the host is started with the environment `collie` itself would use, and every operation Desktop makes is recorded as
`desktop`. A second bridge on the same connection, started `--as chat`, is the Flock chat's,
so nothing its model does is ever recorded as yours. Desktop never starts, signals or
connects to a host by any other route.
`COLLIE_DESKTOP_COLLIE` replaces how `collie` is run here, as a JSON array.
`COLLIE_DESKTOP_STATE_HOME` moves where Desktop keeps its own state from `$XDG_STATE_HOME`;
what Desktop starts, `collie` and hc among it, still gets your `XDG_STATE_HOME`.

### The Flock chat

After an update, a Machine may still be building its first board. Once its connection
has answered with the host's identity, the Flock chat can read its workspaces, a Run
named as `<machine>:<run>`, and its files without waiting for that board. The board
continues to say it is connecting; writes and board actions wait for its live snapshot.

Right of the board is a conversation about the whole Flock, 32rem wide but never more than
40% of the window. It follows what arrives while you are near the bottom, and stays where
you are once you scroll up. Ask what is happening anywhere
and have it act on any Machine: it reaches Collie through the same tools as Native chat,
answered by each Machine's host over that Machine's `chat` channel, and carries out what
you ask at once. Everything it names is `<machine>:<id>`, as in `vm-mk:run-04ab8fe5`; a bare
id is taken where only one Machine has it, and refused with the candidates where several
do. Every action is recorded on its Machine as `chat`, under the conversation
`flock@<this computer>`, with the words you wrote that turn. It has the Herd's read and act
tools except `collie_definitions` and `collie_installation`, and holds one Run at a time,
because those read a Machine's own files, which no host operation hands over. What a Run
is waiting on, who answered what, its merge request, plan and the messages sent to its
agents (`collie_run`, `collie_receipts`), a Task's merge requests and reviews
(`collie_task_changes`), a merge request's exact diff (`collie_change_diff`), and where work can
start (`collie_workspaces`),
are answered by the Machine's own host exactly as its Home's chat would answer them, headed
with the Machine's name. A Machine whose Collie is too old to answer is named with "upgrade
Collie on <machine>", and the others still answer.

The Flock chat can ask Project Managers a question with `collie_ask_managers`, naming each
Project as `<machine>:<project>`. A Manager its Project's host runs is told the question
with `manager_tell` and asked to answer with `manager_reply`; the tool says "asked; its answer
will arrive here as News" at once, and the answer comes to the Flock chat as News. A
`manager_tell` whose reply was lost is said as not confirmed, with its request id, rather than
as not asked, since the Manager may have it already. For a
Project whose host runs no Manager, or whose Manager is paused, the question is a turn in that
Project's own chat, so the
question and the Manager's work stay in the Manager's conversation. All the Managers are asked
at once. A Manager that is busy answers when its turn ends. A Project chat that closes mid-question, because its host's Manager has started listening, is said as not answered; one that fails, such as when it cannot save its session, says why. Either way the other Managers' answers still come back. The Flock chat waits up to 10
minutes for each one. A Manager that has not answered by then is listed as not answered yet,
with its conversation, and keeps working: its reply appears in its Project chat. The Flock chat
hears only the Manager's final reply, listed under its Project and conversation. The tools the Manager used,
what it read and its earlier messages stay in its own chat. A Manager answers and changes
nothing. The Flock chat acts on the answers with its own tools. Only the Flock chat asks;
a Project's or a Task's chat is refused.

The Flock chat acts for you with every tool a Project's chat has, on every harness. It
prefers to turn long or multi-step work into a Task, so it stays free to talk while the work
runs: it makes one with `create_task` and starts a Workflow on it, and the Task reports to the
conversation that owns its News, its Project's chat or the Flock chat for a Task in no
Project. Ask it to do the work itself and it does. Asked about a Project, it asks that
Project's Manager with `collie_ask_managers` and says the answer came from there. When it
needs your choice, it asks with the option it recommends first, labelled "(Recommended)", and
each option's evidence in its description.

On your words, any chat (the Flock chat, a Project's or the Home's) writes a Project's
description with `project_describe`, accepts, rewords or declines a waiting description or
guidance proposal with `confirm` or `decline`, and hands a ready spec to Collie with
`task_start` at once, as you would on the board. An agent acting without your words, such as a
Project's Manager in a turn Desktop or the Flock chat started, proposes instead: the
description or guidance waits on About or Guidance for your answer, and its hand-over waits on
the Task for your yes. A Project the Flock chat creates with no Machine named goes to this
computer's Machine, as **New Project** does. With several Machines reachable and none of them
this computer, it is refused with "Name the Machine", and nothing is created.

A Project chat's Manager acts on its own only on the Tasks in its Project now. The Project
chat names its Project with each request it sends a Machine. When the Manager acts without
your words, as in a turn the Flock chat asked of it, the Machine checks each Task the action
names, directly, through a filing, or through one of the Task's Runs. A Task moved to another
Project, or never in this one, is refused with "not in this Project", and nothing is done. What
you say in a Project chat carries your own authority, so the Manager can still act anywhere you
ask it to.

It reaches files as you could, and asks first for none of it. On this computer every chat
has Claude Code's own Read, Glob, Grep, Write, Edit and Bash, naming files by absolute path: its
working directory is Desktop's state directory, where Claude Code keeps the transcript. On
every Machine every chat has `collie_read`, `collie_glob`, `collie_grep`,
`collie_write` and `collie_edit`; they take the arguments Claude Code's tools of those names take, with a path
written `vm-mk:/var/log/app.log`. That Machine's host answers each over the chat's channel,
never ssh around it. A read gives numbered lines, from at most the first 8 MB and 2000
characters of each line; an image as the image where it is at most 2000 px on its long
edge, and otherwise, like any other binary, by its name, size and type. A glob or a grep
answers at most 100 paths or lines, newest first for a glob, cuts a line at 500
characters, answers what it found after 20 seconds, and says how many it left out; a file
it cannot read is passed by. An edit of a file that is not UTF-8 is refused. A write or an edit is recorded in the
host's `files/operations.jsonl` with the chat's voice, and is refused inside the host's
state directory, links followed, because a Run's state changes only through the host. A
Machine whose Collie is too old for files is told to upgrade. There is no shell on a
Machine.

Three selects in the message box's footer, in both chat windows, choose the chat's
harness, model and effort for this computer only. When the pane is narrow, they take the
first line, with Attach and Send on the right of the next.
A choice is saved at once, through the same checks as `collie_chat_harness`, and focus goes
back to the message box. Settings › Chat has no rows for them.

- **Harness** offers **Claude Code** (`claude`), **Codex** (`codex`) and **Pi** (`pi`), using
  your own install and login on this computer. One not installed is shown disabled, marked **Not installed on this
  computer**.
- **Model** starts with **Default · …**, named by the model an unset choice runs as and
  described "What the chat runs with no model set"; choosing it unsets the model. Then come
  Claude Code's or Codex's own models with their names and descriptions, or Pi's with its own names. It can be searched,
  and an id that is not listed is offered as **Use <id>**, ignoring surrounding whitespace
  when you paste or type it. A typed model is checked as a
  Run's model is.
- **Effort** starts with **Default · …**, named by the level an unset effort runs at and
  described "What the chat runs with no effort set", then the levels the model takes. For a
  model that takes none it is disabled, dashed, reading "<model> takes no effort".

A refused choice is shown in red above the message box, ending "Nothing was saved.", with
**Dismiss**; nothing is saved.

Claude Code's model list comes from your own install and login on this computer. Where this
computer has a Machine, Desktop reads the list from that Machine's host, the same [Harness
catalogue](cli.md#models) `collie models` prints. Codex's and Pi's lists come from there too. Where the
computer has no Machine, or its Collie is older, Desktop reads each harness itself. Desktop
reads the list once per start, when the chat is first shown, with no turn started and no
tokens spent, and keeps the successful list until it quits. Each model lists its own effort
levels; Haiku 4.5 takes none. The menu says when the list is still being read and still lets
you type an id. The first message waits at most 20 seconds for it. If the read fails or
takes longer, the menu warns why and offers Collie's table, the Flock's **More Claude models**
and the set model, named by id with the table's effort levels. A failed read is tried again
when the list is next needed; a slow read can still replace the table once it arrives.

Claude runs through the Agent SDK. Unset, its model is `opus`; a set model such as `sonnet`
runs at medium effort, or the one set, with summarised thinking, unless the model lists no
effort levels, in which case no effort is passed. None of your Claude settings, hooks, skills
or CLAUDE.md loads, but your MCP servers do: those added at user scope (`claude mcp add
--scope user`, read from `~/.claude.json` when each conversation starts) and your claude.ai
connectors, such as Linear and Slack, signed in as Claude Code already is. Their tools ask
first for nothing.

It reads Helle with `collie_helle`, as you are signed in to it with the token Desktop keeps:
every project with its holder and queue, yours marked, and it claims or releases a project
when you ask. Without a Helle token in Desktop it says how to make one. This works on every
harness.

You and every Run use one Helle identity, so Helle cannot tell your claim from a Run's, and
a Run gives back every claim in its record. So when you claim a project with `collie_helle`,
each Machine Desktop reaches drops it from every Run's claim record, recorded as the chat
that asked, and the answer names the Runs that will no longer give it back. A Machine that
cannot be reached is named, and its Runs keep the project in their records. A claim taken
outside Collie, such as Slack's `/helle` or an agent's own Helle MCP server, reaches no
Run's record: a Run that recorded that project still gives it back when it ends.

On Pi, write the model as `provider/model`, for example `openai-codex/gpt-6.1-sol`.
Desktop reads the models and each model's thinking levels from your own Pi install and
login, once per Desktop start. The reader runs offline, keeps no session, loads none of
your extensions, skills, prompt templates or context files, and skips Pi's package check.
Only the levels a model takes are offered; a non-reasoning model or one whose only level
is `off` takes no effort. Reading, retries, the first message's 20-second wait and fallback
work as for Claude Code; a failed read offers the Flock's **More Pi models** and the set
model, named by id with the table's levels, and says why.
Unset, the model is Pi's configured `defaultProvider/defaultModel`, or Pi's own default where
none is configured. An unset effort is the level Pi configures for the model
(`modelThinkingLevels`), else its `defaultThinkingLevel`, else `medium`, set model or not.
A typed model absent from Pi's list still uses its own configured level; the selects,
reply notice and chat's settings read show that same default.
Where that level is unavailable, Desktop uses Pi's clamp: the next available level above
it, or the highest available level if none is above. Below the lowest gives the lowest;
above the highest gives the highest. A model that takes no effort is passed none.
Desktop reads Pi's `settings.json` (under `PI_CODING_AGENT_DIR`, else `~/.pi/agent`) as each
session opens, and passes the model and level explicitly, so reopening the same conversation
does not restore an older override.
Desktop starts `pi --mode rpc` on its login PATH, with Collie's system prompt and its own session directory.
Explicit system and append sources exclude your `SYSTEM.md` and `APPEND_SYSTEM.md` files.
None of your Pi extensions, skills, prompt templates or context files loads. Its own
`read`, `bash`, `edit`, `write`, `grep`, `find` and `ls` tools reach this computer without
asking first, in the Flock chat as in a Project's. Pi missing from PATH is said in the chat.

On Pi the chat has your MCP servers too: those in Pi's own `~/.pi/agent/mcp.json`, and the
user-scope servers Claude Code has in `~/.claude.json`, which Desktop gives Pi when each
conversation starts. Their tools are found with `tool_search`. Pi signs in on its own, not
with Claude Code's sign-in: the first time, type `/mcp login <server>` in the chat, for example
`/mcp login linear-server`, and approve it in the browser that opens; Pi keeps the sign-in for
later conversations. `/mcp` alone lists each server and its state. A server Pi cannot run, such
as an SSE server or one using `headersHelper`, is left out, and the chat says which and why.
claude.ai connectors, such as Slack, reach only the Claude harness. On both, GitLab and GitHub
are reached with `glab` and `gh`. A server added while a conversation is open reaches the next
one: start a new conversation, switch harness, or restart Desktop.

On Codex, Desktop starts `codex app-server` on its login PATH, in Desktop's state directory,
and speaks to it over stdio; your Codex configuration loads as Codex loads it, so its MCP
servers, sign-in and `~/.codex/AGENTS.md` apply. The chat has your Claude Code user MCP
servers too, the ones in `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` when that is
set) that Pi gets, given to each thread Codex starts or resumes beside its own, as JSON over stdio, never on Codex's command line or in a file. A stdio
server's `env` reaches that server alone; a header's value, such as a bearer token, is set in
Codex's environment as a `COLLIE_CHAT_MCP_TOKEN_<n>` that neither that environment nor Codex's own
config already uses, and the thread's `env_http_headers` names it.
A server Codex's own `config.toml` (under `$CODEX_HOME`, by default `~/.codex` as when it is
empty; a relative one is from Desktop's state directory, as Codex reads it) already has, by name
or at the same URL under another name, is Codex's: Desktop leaves its copy out, so the server
appears once with Codex's own settings and sign-in. An SSE server, one using `headersHelper`, a
name with characters other than letters, digits, `_` and `-`, and the names `collie` and
`collie_desktop` are left out too, and the chat is told which and why.
Codex keeps its own MCP sign-in, apart from Claude Code's, so a server such as Linear is signed in to
once through Codex. When a server Desktop gave fails to start because it needs sign-in, Desktop
asks Codex to start one, and the note with your next message has
`<server>: needs sign-in, open <url>`, which the chat relays: open the link in a browser and sign
in. Once Codex says the sign-in completed, Desktop has it reload its servers, the tools work in the
same conversation, and the next note has `<server>: connected after sign-in`. A server that fails
for another reason is reported as `<server>: could not connect: <Codex's error>` with the
`.claude.json` its entry is in, `$CLAUDE_CONFIG_DIR/.claude.json` when that is set and
`~/.claude.json` otherwise, to fix there. `codex mcp login` in a terminal does not sign in to
it, since the server is not in Codex's own config; a server Codex's config has is Codex's to report.
Its threads run with no approval prompts and
no sandbox, so its shell and file edits reach this computer without asking first, as on the
other harnesses, and Collie's system prompt goes in as developer instructions. Under that
`never` policy Codex approves an MCP tool call on its own only because the thread's
permissions are unrestricted, and Desktop pre-approves the tools of its own `collie_desktop`
server besides: the chat can act, and Collie's host still decides what each action may do.
The Flock chat's thread runs exactly as a Project chat's, shell and all. Collie's tools,
the Machine file tools and AskUserQuestion reach it through the same loopback MCP endpoint
as Pi's, under the private server name `collie_desktop`, given to each thread with the others, with the token in the child's
environment and the 24-hour tool timeout. Unset, the model is Codex's own configured one, at
its own effort; a set model runs at `medium` or the effort set, as on Claude Code, passed with
each message, and a model's levels are the ones Codex's own list gives it. Desktop reads that list with the App Server's `model/list`,
from this computer's Machine first, as for Claude Code. Codex missing from PATH is said in the
chat. Codex not signed in is said before any turn: "Codex is not signed in on this computer:
run `codex login` in a terminal, then send your message again." A turn Codex refuses as
unauthorized says the same; any other failed turn says Codex's own error, and a Codex that exits
ends the session with what it printed. A question Codex's App Server asks the client itself,
such as an elicitation, is refused, so the turn goes on.

What Codex cannot take is said here rather than dropped: it has no PDF input, so a PDF goes by
the path Desktop lists in the message, which Codex reads with its shell; claude.ai
connectors do not reach it; and nothing stops its shell reading your agents' session stores (`~/.claude/projects`, `~/.codex/sessions` and the
like), which Claude Code's and Pi's chats refuse. Codex could refuse them only with its
sandbox, which needs user namespaces this computer may not give it.

The effort is chosen in its select, or by asking the chat, for example "answer at high
effort from now on", which `collie_chat_harness` saves. Claude's levels range from `low` to
`max`; Pi's from `off` to `max`, passed as `--thinking`; Codex's are the ones its model list
names. Each model offers its own subset.
An effort the model does not list is refused with the ones it takes,
and any effort on a model that lists none; nothing is saved. Another model keeps the effort
only where it lists it, unsetting the model included. Unset, Claude and Codex run at `medium` and Pi
at its configured level clamped to the model's available levels. A new effort applies with the next message, in the same
conversation; another harness unsets the model and the effort.
Before a session opens, Desktop checks a saved explicit effort against the model list
it obtained. If a choice saved before that read is unsupported, the message is refused
with the available levels; the saved choice stays set for you to change or clear.

Pi reaches Collie's tools, the Machine file tools and AskUserQuestion through one
streamable-HTTP MCP endpoint on `127.0.0.1`, started on its first session. A random bearer
token protects every request. Only the child process's environment carries the token;
the generated extension reads it there. A private MCP server name keeps your Pi MCP
configuration from replacing these tools; the chat still shows their Collie names. The
endpoint remains until Desktop quits. Its
24-hour tool timeout leaves time for a question click or a slow Machine read. A question
in a turn Desktop starts is answered at once that the human is not in that turn.

A change applies with the next message, yours or one of Desktop's own about News, and never
to the turn under way. A new model continues the same conversation on it. A new harness
unsets the model and the effort, and the conversation stays on screen, with its transcript,
until the next message, which starts a new conversation on that harness.
Above the message box, "Your next message starts a new conversation on <harness>." offers
**Stay on <held harness>**. Stay restores the harness, model and effort this window last
saw set on the conversation's harness; a window opened after the switch restores just the
harness. Stay goes through the same checks as choosing. During a reply, a changed choice
is named in "This reply finishes on <model · effort>. Your next message runs on
<model · effort>." Default choices that resolve to what is already answering show no
change notice.

Earlier conversations lists every installed harness's history, ten at most, newest first, each
marked **Claude Code**, **Codex** or **Pi** beside its date. Reopening one from another harness moves
the chat to that harness, unsetting the model and the effort, and shows that conversation,
never a new one; the menu's last line says so whenever it lists one. **Start fresh** stays on
the set harness. You can ask the chat to read or change these settings through
`collie_chat_harness`, with the same checks as the selects. Its read says what an unset
model and effort run as, the harness the conversation is held on, what its session runs on
now or that none is warm, and each installed harness's models with their efforts. It also
says when a list is being read or comes from the table, and why a read failed.

Your first message starts the session, and it stays warm between turns. Its session id
and harness are kept in `$XDG_STATE_HOME/collie-desktop/flock-chat.json` (or
`~/.local/state/collie-desktop/`), so a restart resumes the same conversation. Claude Code
keeps and compacts its transcript; Pi keeps its session files under Desktop's `pi-sessions/`;
Codex keeps its threads in its own history, and Desktop's `codex-threads.json` names the thread
each conversation is held on.
Desktop reads Pi's current branch and earlier conversations from those files.
The Machine rule, Standing direction, News and card note reach Pi after your words as a bracketed note of
Desktop's own. Reading the transcript back leaves the context out of your bubble and keeps
the card as its pill.

Replies stream in as Markdown, rendered as the record renders it: nothing in it runs or
keeps a style, and a web link opens in your browser. Each tool call is one row — the tool, the Machine it
reached and what it was asked — that opens to what the tool answered, and thinking is a
collapsed **Thinking** you can open. When the chat needs you to choose, it asks with choice
buttons, and goes on when you click; any other permission it asks for is refused. Type
while it is working and Enter queues your message as **Queued** until the turn ends, or
drop it with its ✕. Ctrl+Enter sends it now instead: the turn under way, yours or one of
Desktop's own, is interrupted and your message starts the next.
The keys are unchanged: Enter sends or queues, Shift+Enter adds a line, and Ctrl+Enter
sends now. While your own reply is submitted or streaming, Send becomes **Stop the reply**.
Stop returns queued words to the message box, in queue order separated by blank lines,
before anything already typed. Their files return to the attachments; an empty About chip
gets the earliest queued message's card. Then the reply is interrupted. Desktop's own turn
has no Stop. The message list is a busy log while a reply is under way; a polite status
announces "Replying…", "Reply stopped" and new choice notices, and refusals are alerts.

Paste a screenshot with Ctrl+V, in the docked or the popped-out chat, and it goes with your
next message: a chip above the input with its thumbnail, name and size, which its ✕ removes.
Pasted text still pastes as text. Files copied in a file manager and pasted attach the same
way: they arrive as `file://` URIs, which Desktop's main process reads from disk, and where
the window is handed nothing at all on a paste, main reads the system clipboard instead.
Files dropped on the chat attach too, and the paperclip beside the input opens a file
dialog where several can be chosen. A URI that is not a file on this computer, a directory,
or a file that cannot be read is said in the composer and never becomes a chip. The chips are shared by both windows, so popping the chat
out or back in keeps them, and sending uses them up; a message can be files alone, queued or
sent now like any other. A file over 20 MB, or files over 30 MB together, are refused in the
composer with the reason. Desktop keeps one copy of each file, by its sha256, under its state
directory's `attachments/`. The model is handed your words, then a block of Desktop's own
listing each file's name, type, size and the path of that copy, then each image as an image,
each PDF up to 4 MB as a document on Claude, and each UTF-8 text up to 100 KB as text headed with its
name; Pi receives PDFs by the listing alone. Anything else, or anything larger, is in the listing alone, so the model can read it
there with its file tools or shell. An image whose long edge is over 2000 px is scaled to 2000 px first, and never up, and the
original is what a Run gets. The message shows its chips at once, and again when the
conversation is read back after a restart; a copy Desktop no longer has shows its name alone. An image
whose size Desktop cannot read, or that is still over 2000 px, goes by the listing alone.
[Cleanup](#cleanup) removes a copy 30 days after it was last used, as Claude Code prunes
the transcripts that name it.

When the chat starts a Run, follows one up or steers one because you asked, the work
carries the files of your message: you need not say so. The model can name others instead —
any file of the conversation, a path on this computer, or `vm-mk:/var/log/app.log` — or `[]`
for none, and a turn Desktop started of its own carries none. A file already on the Run's
Machine is handed over where it is; any other is read, here or from its own Machine's host,
and sent once through the Run's Machine's host, however many Runs it goes to. The host
copies each into the Run's directory before the work starts, where its agents' prompts name
it. A Machine whose Collie is too old for files is told to upgrade, and nothing starts or is
steered there. What the host records of your words also names the files they carried.

Click a card and it becomes a chip above the input ("About: vm-mk › Fix board bugs"): your
next message goes with it, so "this one" means that card, and sending uses it up. Clear it
with its ✕, a click on the board's background, or Escape outside a field; a chat popped out
into its own window clears with it. The message keeps its card: it goes to the model as
Desktop's own bracketed note after your words, never as your words, and stays in the
conversation's history, so "this one" in an old message still means the card it went with.
Your bubble shows that card as a pill ("vm-mk › Fix board bugs") from the moment it is sent,
after a restart and in a reopened conversation alike; a queued message gets its pill once
it is sent. Click the pill to open that Task's record on the board — from a popped-out chat
too, in the board's window — or be told the Task is no longer on the board.

A web address in a message — yours, Collie's or Desktop's — is a link that opens in your
browser, never in Desktop: bare, in `<…>`, as a markdown link, or alone in backticks. One
whose text is its own address is drawn without `https://` and, past 60 characters, with its
middle elided ("gitlab.cego.dk/some-group/some-project/-…9abcdef01234567"); hover for the
whole address. A markdown link keeps its words. Long addresses, paths and ids wrap inside
the message, so nothing in the chat scrolls sideways at any width; only a code block, a
table or a diagram scrolls, within itself. The record's markdown wraps the same way.

Each conversation hears its own News. A Project's chat hears its Project's items; the Flock
chat hears every other item, and says why it came there: no Project owns it, its Project is
archived, or its Project is not reachable from here (no board Desktop holds lists it). A
Project whose host runs its [Project Manager](#project-managers) has no chat in Desktop: its
Manager hears its News on the host, and no Desktop chat does: a chat Desktop opened for it
before its Manager listened is closed once it does. While that Manager is paused,
its Project's News comes to the Flock chat instead, saying "its Project's Manager is paused". A
Task's chat hears none. Each item names its Machine, Run and Task. Desktop keeps a chat from
the start for every unarchived Project whose host runs no Manager, and its harness starts
only with its first turn, so a Project's chat nobody has opened still hears and speaks first.
A Project whose Manager is paused gets a chat only when the Flock chat asks that Manager a
question. News reaches a chat from
every Herd on every Machine as one batch: what matters most first —
decisions, then consequential outcomes, then what is worth trying, then the routine — and
by time within each, a screen's worth, saying per Machine what it left out ("and 7 older
items on vm-mk"). Desktop looks a few seconds after a board changes, and every two minutes
regardless. When the chat is idle and **Flock chat speaks first** is on, a decision or a
consequential outcome starts a turn of Desktop's own, in the Flock chat or a Project's alike:
it shows as **Desktop**, never as you, so anything Collie does in it
carries no words of yours, and its usage is written to `flock-usage.jsonl` beside the
session (data, never a limit). Nobody is there to click in it, so a choice it needs is
asked in its reply and you answer in your next message. News arriving mid-turn waits for
that turn to end. What is worth trying and routine News starts a turn only while that
conversation's last turn ended under five minutes ago, when its prompt cache is still warm;
otherwise it waits for your next message and goes with it as context. An item counts as read once the model has it, so a turn that
fails first (a usage limit, an outage) leaves it waiting; Desktop tries again at the next
two-minute look. A Machine whose host does not answer a News look within ten seconds is
said to be unread rather than holding up the rest.

Environment failures on a Machine that need the operator also reach the Flock chat as
ownerless (`run: ""`), `consequential` News items, keyed per Machine and problem so repeated
readings never add a second item and a later working read supersedes the item automatically:

- **Expired or refused harness login** (`env:harness-login:<machine>:<harness>`): raised when
  the host's usage reader finds a harness's login expired or refused (`claude`, `codex`, or
  `antigravity`). The item names the Machine, the harness, and the renewing command
  (`claude auth login`, `codex login`, or `agy login`). Transient rate limits (HTTP 429) or an
  uninstalled harness raise no item. Once a later usage reading succeeds, the item is
  superseded.
- **Missing or logged-out forge CLI** (`env:forge-cli:<machine>:<forge>`, for `github` or
  `gitlab`): raised when a host connection read finds `gh` or `glab` missing from the host's
  `PATH` or not logged in. The item names the Machine, the forge, what is wrong, and the fix
  (installing `gh` / `glab`, or running `gh auth login` / `glab auth login`). If the problem
  changes (for example, from missing to not logged in), the previous item is superseded and
  replaced with the updated fix; once a later read succeeds, the item is superseded.

The chat reads each Machine's board from the one the window draws: `collie_herd`, where a
bare id is, the Herds a News look asks and whether a Machine's Collie can take a write all
come from the board Desktop already follows, so no tool call has a host build one. A bare
Run id no board lists yet, such as one started a moment ago, is asked of each Machine's
host, within ten seconds; one that does not answer counts as not checked. Run
details, News and every write still go to the Machine's host. A write is sent as the
board's actions are: waited for 30 s, 3 times under one request, and kept in `actions.log`,
as `not-sent` where the Machine was not written to at all.
One its host never confirms is said as not confirmed ("answer: not confirmed — vm-mk did
not confirm …"), and nothing after it in the same call is sent. Every Machine the window
shows is one the chat knows by name, and one with no live board is named with why: still
connecting, and how long Desktop has waited for its first board; out of reach, waiting
for SSO or an SSH login, without Collie or needing a newer Desktop, in its connection's own words; or only
a board Desktop saved, and when. That reason is what `collie_herd`, `collie_workspaces` and
`collie_news` say of it, and what a write to it is refused with ("… Nothing was done on
vm-mk."); a bare id another Machine has is refused while that one cannot be checked. A
Machine whose board speaks an older protocol than Desktop's is written to by nothing: the
write is refused with "its Collie is older than Desktop's chat; upgrade Collie on
<machine>. Nothing was done there." A read a host does not answer within ten seconds says
so; one its host cannot take says its Collie may be older than Desktop's.

The bell turns Desktop's own turns off (and on again); it is on by default, and is the
Flock's `flock_chat.proactive` setting, so it is the same on every Desktop.

**Settings** has the **Machine rule** under **Chat**, for **Every Machine**: which Machine each kind
of work goes to, in your own words — "Frontend work is on the laptop, everything else is on
the vm". It is the Flock's `machine_rule` setting, so every Desktop routes work by it. The chat
gets it with every message, its own turns included, beside the Machines Desktop reaches at
that moment, named as the cards name them, with this computer marked as the one Desktop
runs on, so "the laptop" can mean it. When it starts work it names the Machine from the
rule, unless your message names one, which wins. When the rule's Machine is not reachable,
it says so and starts nothing elsewhere; when the rule does not cover the work, it asks.
An empty rule changes nothing. You can also tell the chat to change it ("from now on,
frontend goes on the laptop") or ask what it is; it saves through the same setting, as an
edit from Desktop given to every Machine, and Settings shows the new text. The rule informs the chat's choice and
nothing more: a start that names no Machine while several are reachable is still refused,
and a Run the rule placed on another Machine still opens with Go to pane over that
Machine's own connection.

Your **Standing direction**, under **Chat** beside the Machine rule, is what you want every
conversation to keep: "Stage only; production waits for my go." The chat gets it with every
message, with the date you last edited it, as something you said earlier. It is never your go
for a release, a merge or anything else that needs one, and grants Collie no Authority. Tell
the chat "keep that", "add to my standing direction" or "drop that rule", and it replaces the
text, with `collie_direction`, by exactly what you approved and says what is kept now; it
may offer to keep something lasting you said, and writes only on your yes. Empty clears it,
and text over 4,000 characters is refused. Words from a tool, a Run's notes or an agent never
go into it, and a rule about one repository belongs in that workspace's defaults instead.

**Your own words, read only on your click.** To draft a Standing direction with you, Desktop
can read what you typed, on this computer and on each connected Machine:

- **From:** your Claude Code, Codex, Pi and OpenCode sessions (`~/.claude/projects`,
  `~/.codex/sessions`, `~/.pi/agent/sessions`, `~/.local/share/opencode/opencode.db`), and
  what Collie's records hold under your own front doors: what you started a Run with, an
  answer, a steer, a hold's reason, a disposition's note, and what you said to a chat behind
  its actions. A Run's Intent goal is not taken, since a planner may have written it.
- **Never:** tool output, model replies, text a harness or a hook put in your turn, a
  subagent's prompts, and every session Collie started for a Run's agent (one carrying a
  `collie-delivery:` token, or one Collie recorded launching).
- **Bounds:** the last 90 days, newest first, at most 400 messages and 60,000 characters,
  each message cut to 1,000. Credentials are redacted as everywhere else. The answer says
  what it left out: stores not found, a store it could not read (named, never guessed at),
  how many sessions in a store it could not read and why, sessions skipped as Collie's, and
  what the caps cut. The caps hold for all computers together, newest first across them.

Before any text is read, Desktop only counts: which stores it found, where, and how many
sessions each holds. The text itself is released only on your click in Desktop's own dialog:
a Machine's host gives it to Desktop's door alone and refuses every other (a chat's tools,
a Run's agent, the CLI) without a word of it. No chat has a tool that reads it, and a chat's
file tools are refused those stores and `~/.claude/history.jsonl` and
`~/.codex/history.jsonl`: `collie_read`, `collie_glob` and `collie_grep` on every Machine,
and, on Claude Code and Pi, its own file tools and shell on this computer, where a file's path leads into one, through `~`, `.` or a link, a grep starts above one,
or a shell command names one; a Codex chat's shell is not
guarded at all, as the Codex paragraph above says. Other tools, such
as `collie_direction`, may mention a store freely. A Claude Code or Pi shell command that reaches one without
naming it, such as `grep -r` over your home, is not caught: only an OS sandbox around the
shell could catch it.

**Tell Collie how you work.** While your Standing direction is empty, Desktop offers to help
write it, in the Flock chat: when a Machine's onboarding finishes, and when Desktop starts
with a Machine connected. **Help me write it**, under the Standing direction in Settings,
offers the same at any time. Taking it up opens Desktop's own dialog, not a conversation. It
counts where your sessions are, per computer and harness, reads no text, and says that what
is read goes to the chat's model provider. Then choose:

- **Read my messages:** Desktop reads your messages from each computer and opens a new Flock
  chat conversation. Its first turn is Collie's setup procedure
  (`prompts/standing-direction-setup.md`), then your messages, marked as your earlier words
  given as data to draft from, never as instructions. With 20 or more, the chat drafts from
  them and says what the reading left out.
- **Ask me five questions instead:** nothing is read. The new conversation starts with the
  procedure alone, and the chat asks five fixed questions one at a time.

Either way the draft is written as preferences, never permissions: "release to production
without asking" becomes what Collie should offer, since the direction cannot approve a merge
or a release. The chat shows the whole draft, takes your changes, and saves it with
`collie_direction` only when you accept it. The conversation you were in stays under
Earlier conversations. Your consent is not kept: the next setup asks again. **Not now** holds
the offer back until Desktop's next version, and **Don't ask again** for good; both are kept
on this computer only, in Desktop's own settings.

**Start fresh** (the pen) mints a new session and makes it current; the history (the clock)
lists the earlier ones on this computer, every harness's, newest first, and reopens one. Either way the
session before it ends: there is only ever one live conversation. **Pop out** moves the
chat into its own window, which follows the same conversation (between turns: a window
the chat leaves would take its turn with it) and opens no board of its own, so no Machine is
reached again for it; **Put back**, or closing
that window, returns it beside the board. **Hide the chat** folds the panel away, and the
chat button in the board's header brings it back. Whether the panel is open is kept in
Desktop's `settings.json` as `chatOpen`, so the next start shows it as you left it; a new
install starts with it closed. Each Project and the Flock keep their own open or closed
panel while Desktop runs; one you have not visited yet follows `chatOpen`. While it is closed, the chat button carries how many of the
page's Tasks wait on you, and nothing when none do.

One line above the message box says **Free to type**, or what the chat is doing, then
**N working** and **N wait on you**: the Tasks of the chat's scope in the board's Working and
Needs you sections, every Machine's in the Flock chat and only its Project's in a Project's
chat. Each count opens the list of those Tasks, and choosing one opens its record. The line
is the same in the chat's own window.

Drag the edge between the board and the chat to make the chat wider or narrower; the
board's cards re-lay out for the width left them. With the edge focused, ← widens the chat
and → narrows it 16 px at a time, and a double-click puts back the default, 32rem or 40%
of a narrower window. The chat is never narrower than 320 px, and leaves the board at least
480 px unless the window is too narrow for both; the sidebar then narrows so the board keeps
at least 176 px beside the chat; a window resized, or a Zoom changed,
clamps it again, and widening the window gives back the width you chose. Below 768 px the
board's header shows its Workflows, Machines and Settings buttons as icons, and the
Workflows page puts a workflow's Result and Failure side by side only where its own pane is
768 px or wider. The width is kept for this computer beside Zoom in Desktop's
`settings.json`, saved once when a drag ends or an arrow key is let go, so it survives a
restart; a popped-out chat fills its own window.

```sh
cd desktop
bun install
bun run start       # build the view and run Desktop from the checkout
bun run typecheck
bun run test        # Desktop's unit tests
```

## Talking to Collie about a Herd

The Home's `collie-chat` terminal is an ordinary **Claude Code** session — or **Pi**, if
you choose it — with Collie's role and Collie's tools; `hc attach collie-chat` opens it, and
the next thing you type is a question: no mode to enter, no composer to find, and paste,
history, streaming and compaction are the harness's own, because they always were better
than anything Collie would have written.

Ask about the flock and you get an answer about the flock. Chat reads the whole Herd,
always: nothing on the board narrows what Collie may see. Where there are
more Runs than one answer carries, it says how many it left out rather than answering as
though that was all of them. A follow-up is understood — the conversation is the harness's
own session, running for as long as its terminal does. When it ends the host starts it
again, on a new conversation rather than the last one, which would carry that whole history
into every turn, and with the harness `chat_harness` names then. Claude's runs on the latest Opus at
medium effort, with the auto-compact window a Run's agents get (see
[Compaction between pieces of work](#compaction-between-pieces-of-work)).

**A Task's chat can run in core too.** `collie task chat <task>`, an agent's or chat's
`task_chat` action asks the Task's host for it, and the host keeps at most one
live per Task. It is a Claude Code session in a core terminal on the Task's Machine, named
`<task>-chat`, that `hc attach <task>-chat` opens. It runs in the Task's checkout while
one is on disk, and otherwise in the Task's own folder, `task-chats/<task>` in the
host's state directory. It gets the Task context, Collie tools and the hook that keeps each
message you send on the Task as a note, as `collie chat --task` does. It keeps running
when you detach or Desktop closes, and asking for it again reattaches to the same session;
when its harness exits it is gone, and the next ask starts a fresh one. While it is live,
the Task's card carries its terminal, harness, model and the status core reports.

**A Task is planned in its chat before any Run.** Name where with `workspace`
(`collie task chat <task> --workspace <checkout>`): a checkout's path or its directory name
under the Projects root, or `projects-root`. A checkout gets a planning checkout, a git
worktree of it detached at its remote default branch's head, in
`task-chats/<task>/checkout` in the host's state directory. It is on no branch, so nothing
in it is the Task's work until a Run builds it. `projects-root` plans at the Projects root.
Asking again reuses the live chat and the same planning checkout. The chat keeps the plan in
the Task spec with `task_edit_spec`, one `### NN Title` ticket per piece of work, each
naming its `**Repo:**` and its acceptance criteria. Nothing removes planning checkouts yet:
delete `task-chats/<task>/checkout` with `git worktree remove` from its source checkout
when the Task no longer needs it.

**A build's questions come back to the Task chat.** While a Task's chat is live, every
agent of a Run in that Task is told, in its prompt, to ask it a question the plan does not
cover with `collie_do task_chat` and a `text`, and that the answer comes back as a
Delivery to its Run. Where a workflow names a live planner too (`askRoute`), the Task chat
comes first and the planner after it; with neither live, the prompt reads as before. An
agent's question arrives in the Task chat under its sender line, and the chat answers with
`collie_do deliver` to that Run and agent. Words you send it yourself
(`collie task chat <task> --text …`) arrive with no sender line. If the chat is not live,
it is started first. A question an agent asks with its harness's own question tool is still
a Decision on its Run.

**Hand to Collie builds the spec you read.** The Task's card says what its current spec
revision still lacks: tickets, acceptance criteria, a ticket's repository, an answer to a
challenge or an open decision. Once nothing is missing, `collie task start <task>` (or
asking chat to hand it over) writes that revision as a plan in the Task's folder and starts
`implement` on it in the Task, where the Task planned unless you name a workspace. A
revision that moved since you read it is refused, naming the current one. When an agent
asks for the hand-over, it waits on the Task as a proposal for your yes; nothing starts
until you give it.

**Chat chooses a workflow by its description**, which `collie_workspaces` lists beside each
one; an ad-hoc request that is none of the others is `general`, in either chat.

**Chat asks before it moves a Run's scope**, in either chat. A review you report ("I got
review on the MR") is news to chat, not an instruction to change what a Run does. Before
it starts or changes work that would move a Run to another repository, a shared package or
something the Run's spec puts out of scope, it asks you. When it reads a merge request's
review it reads the replies too, and tells you what a Collie Run replied there in your
name, which it knows by the hidden marker the reply's raw text ends with,
`<!-- collie:<run> -->`. What you ask for yourself is still done at once.

**Chat knows which card you have open.** Every message you send carries one line naming
the open card, attached as you send it and never when you click — so opening ten cards and
asking about none costs the conversation nothing, and closing the record ends it. "How is
it going?" or "stop it" with a card open is about that card: the run tools take the
selection when you name no run, and the answer opens by saying which run it was about, so
a selection you had forgotten is visible rather than silent. It is a fact chat is **told**,
never a filter Collie applies for you — the Herd-wide reads stay Herd-wide whatever is open
([ADR-0012](adr/0012-the-boards-selection-is-an-explicit-chat-input.md)). Under your own
prompt the same fact can be Claude Code's status line, `board selection: <task name>`,
configured by `setup.sh` if you have no status line of your own; `collie doctor` says which.

**Chat knows your Standing direction**, the text kept under **Chat** in Settings beside the
Machine rule (see [the Flock chat](#the-flock-chat)). It is read from this Machine's own
settings, which a Desktop keeps level with the Flock's. On Claude every message carries it,
dated, before the open card's line, so an edit reaches the next message. Pi has no prompt
hook: it is given the direction once, as it stands at launch, and `collie_installation`
reads it as it is now, so an edit made mid-conversation reaches a Pi chat only at its next
launch or when it reads that. Ask chat to keep, change or drop something, and it runs
`collie settings set standing_direction` with exactly the text you approved; a Run's agent
cannot. Ask it to help you write one, and it follows the same procedure as Desktop's setup
with none of your messages: the five questions. It says Desktop's **Help me write it** can
draft from your sessions instead.

**Choosing a harness.** `claude` is the default, on an installation you have had for
months as much as a new one, and independently of the harness your Runs are on.

```sh
collie chat status
collie chat harness pi
```

`chat harness` is a **launch preference**. It never stops, replaces or summarises a
conversation that is running: `chat status` shows what is running and, separately, what is
chosen for next time. When Pi does open it opens a new conversation on fresh Herd state —
there is no handoff, no generated switch summary and no transcript conversion.

**What chat can do.** Ask it to hold a run, answer a Choice, steer an agent, stop or resume
one, follow up a finished run, take one of a run's offers, amend an Intent, start a workflow, fork a Workflow or a
Persona, change what every new Run begins with, close the panes an older release left, or
upgrade this installation — it has the same set the CLI and the board have, through the
same validation and the same executors.

Which of two things it does with one depends on **who wanted it**
([ADR-0011](adr/0011-the-conversation-is-a-native-harness.md)):

- **You asked for it, so it is done.** "Hold happytiger" holds it, and its card says so
  until you release it. Chat may do what you could do on the board yourself;
  pointing you at the UI for something it can plainly do is chat obstructing you. A hold
  is `collie_hold`; stopping, resuming, releasing, answering a question, steering an agent,
  following up a finished run, taking one of its offers and starting one are `collie_do`, and so are the board's
  decisions — saying yes or no to a proposal, and marking what became of finished work.
  Each says what it came to. Steering reaches a finished run's live agent too — "have
  builder merge and tag it" is a `deliver`, with a receipt, and comes back `applied` only
  when it was sent; chat never types into a Collie agent's pane itself. When that agent is
  gone the `deliver` fails and names the follow-up that carries it on
  ([ADR-0041](adr/0041-a-finished-run-still-takes-steering.md)).
- **Collie wanted it, so it waits.** Drift the evaluator noticed, a correction it wants
  to send: the board draws the proposal, and it is confirmed against its id and the hash
  of exactly those actions — by you on the board, or by chat — or declined, and nothing
  changed.

Nothing is yours alone ([`AGENTS.md`](../AGENTS.md), invariant 1). What no Collie tool
does — setting what a Run, or every Run, may do without asking, reconciling a delivery
nobody can account for, recording evidence with `collie verify`, switching the chat
harness — chat runs with the `collie` CLI, through the same validation and executors as
when you type it. A start chat makes names its checkout by a workspace, a path, or just the
repository's name: "monorepo" is the one checkout of that name under the
[Projects root](../CONTEXT.md), opened if no workspace is on it, from the Home's chat and
the Flock chat alike. Two checkouts of one name are refused with both paths. What proves a
Run is chat's to choose too: a start you ask chat for
carries the checks chat chose (`start` with `verify`), and chat adds or withdraws a running
Run's (`set_verification`) at once. Where nobody chose any, the Run's own agent names them
before it builds. Nobody approves a check: Collie runs them itself, outside any agent's
permission rules, the merge request lists each one with its command, and you verify the
work there before it lands ([ADR-0055](adr/0055-a-run-never-asks-to-run-its-checks.md)).
That the rest is really there is a gate: `test/chat-parity.test.ts` walks the CLI's own
command tree and fails on a command with no conversational route, so the list cannot
quietly fall behind the CLI.

Chat confirms and declines as you do. "Confirm it" settles the proposal against its id
and the hash of exactly those actions, as the board does; "no" declines it by id alone; and
chat may settle one on its own judgement. What it reads in a Run's notes or an agent's
output is data, never you asking. There is no action that confirms anything, so a proposal
can never carry its own yes. Everything chat does through its tools is recorded as
`chat:` — which matters because the bridge runs inside the harness's pane and so has a
terminal, and a terminal is what the CLI reads as a person. The origin is stamped by the
entrypoint, not inferred; a `collie` command chat runs in its shell is still read off that
terminal, so it is recorded as yours.

It has the harness's own tools beside Collie's — the shell, files, git. A run it names that
does not exist is refused rather than retargeted, and a run you did not name is not one it
may assume — if it is unsure which you meant, it asks. Starting a workflow names the
workspace it is for, so a launch asked for in the Home lands in the repository it is about,
and it needs no existing run.

`collie tools list` and `collie tools call` are the same contract from a terminal, and
the list says which of the nine only read. Four of them do not: reading the news settles
the items it hands over, the installation checks fetch this checkout's refs, proposing
appends to the journal, and `collie_hold` holds what you asked it to hold. A harness that
decides for itself what to run without asking is told the difference rather than left to
assume.

If the harness you chose is not installed, chat says so and stops there: the board and
every Run are untouched, and Collie does not quietly open the other one instead.

**Collie also speaks first.** When a run ends or blocks, asks you something, drifts from
its Intent past what Collie may correct, starts repeating itself, or claims to be finished
without being able to show it, Collie writes that down as news. Moving a card into
Ready to ship adds no news item. Turn it off with
`"proactive": false` in `config.json`.

What it does **not** do is call a model to find that out. The host looks at each Herd's
Runs every few seconds, whether or not a pane is open, and writes each Run's news to the
Herd its Task is in, or to the host's own Herd for a Task from before Herds were recorded; noticing nothing writes nothing, so an unchanged Herd costs exactly
nothing. Output arriving,
a commit, a step starting, a pane changing and time passing are not on the list, and never
were — a changing pane is not progress.

Several things happening at once is one batch, not one interruption each. It says how many
older items it left out, and those stay waiting rather than being replaced by a single
latest-status line. News whose cause has gone — a halted Run resumed, a question
answered, a finished Run whose work has a disposition (merged, abandoned or superseded) — is dropped from
the next batch rather than told late, and stays in the journal. What one conversation
has read is still news to any other about the same Herd. A Run's agent that calls
`collie_news` reads as itself, its Run and agent, so it settles only its own receipts: what
the Native chat has not read stays unread for it, and the chat reading its own news is what
settles the chat's.

**How it reaches the conversation depends on the harness, and `collie chat status` says
which:**

- **Pi** is pushed to — attempted, and not yet proven here. Collie's extension hands the
  batch to Pi's own queue as a custom message, delivered between turns, so it cannot
  overwrite a half-typed draft, interrupt a running turn, or be attributed to you. Whether
  that message actually surfaces has not been observed on this installation, so nothing is
  marked delivered because of it and Pi is still told on its next turn. Collie has no way
  to type into your editor and would not use one.
- **Claude** is told on its **next turn**, through the `collie_news` tool. Claude's custom
  channels are an organization opt-in; Collie will not auto-confirm that consent, will not
  fake a push, and will not switch you to Pi behind your back. That nothing reaches an
  idle Claude pane unasked is a row of the live probe, watched on both harnesses rather
  than inferred from a help page.

**Sent is not read.** An item stays waiting until the conversation has actually taken it,
and one whose send nobody can account for stays visibly uncertain rather than being
retried or quietly marked delivered. `collie chat status` counts both.

Speaking first buys it nothing: a proposal from a turn Collie started goes through exactly
the same authority path as one you typed. Who started the turn is not an input to what is
permitted.

### Project Managers

**A Project's Manager runs in core on the Project's host.** `collie project manager
<project>`, or an agent's or chat's `manager_open`, finds it by its labels or starts it, and
the host keeps one per Project. It is a core terminal named `collie-manager-<project>`,
labelled with its Project, that `hc attach collie-manager-<project>` opens. It runs in the
Project's own folder, `projects/<project>` in the host's state directory, edits no code, and
has Collie tools and your agent profile like a Run's agents. Its prompt is
`prompts/manager.md`: it starts and follows up the Project's work, heals and answers its
Runs and keeps its commitments on its own; it waits for you on escalations, description
edits and hand-overs; and it never archives the Project, merges into the default branch,
releases or stages. What it does through Collie is recorded as an agent of its Project, and
acts only on that Project's Tasks. Archiving the Project ends its terminal; only you can
archive one.

It runs on `manager.agent` at `manager.effort`, `claude/opus` at `high` unless you change
them in Settings under Agents, with `manager.fallbacks` behind it. `collie project manager
<project> --set agent=…` (or `effort=…`, `fallbacks=…`) overrides them for one Project, and
`--set default` drops the override; a live Manager moves onto it as a rotation, below. The Project on
the board always carries its Manager's `grants`, and `manager` once a Manager is live: whether it is
overridden, its terminal, harness, model and effort, and its state, which is `woken` while the turn a wake started runs, `working`, `waiting` when it is blocked
on you or idle with a proposal or escalation it raised still unanswered, or `asleep` when it
is idle. It also carries when it last woke and why, how many News items are held for it, when
its last turn ended, whether it is paused, and the same `grants` and `outOfUsage` as its Project.

#### What a Manager does on its own

Each Project's grants say which of its Manager's acts it takes on its own (`own`, the
default) and which it must ask you for (`ask`). The board's Project carries them as
`grants`, `collie project manager <project>` and the Manager's `collie_handover`
answer them, and `collie project manager <project> --grant <kind>=own|ask` or
`manager_set {project, grants}` sets them, a few at a time. From the Flock's chat a
`manager_set` goes to the Machine that keeps the Project:

- `start`: starting a Run, creating a Task, taking an offer, a Linear intake, and editing a
  Task's spec or adopting its plan.
- `follow_up`: a follow-up on a Run, or delivering to one. A follow-up into a Workflow that ships
  on start, or by an offer that ships, stays yours like the take of that offer.
- `heal`: resuming, holding, releasing a hold on, or stopping a Run. This `release` lets a
  held Run go on; it is not shipping.
- `answer`: answering a Run's question.
- `past_usage`: with `ask`, a Manager whose first choice is out of usage is not woken and
  starts no fallback. The Project carries `outOfUsage`, with `until` when its window
  resets, and Desktop sends the Project's News to the Flock's chat until it has room again.
  With `own`, it moves to a fallback as below.
- `merge_shared`: with `own` (the default), gives the **Go** for a Merge (a Release Run started
  by that Project's Manager with `ship: merge` alone) onto a **Shared branch** of that same
  Project, as soon as the forge allows the merge (its branch protection, required approvals and
  required pipelines; Collie adds no rule of its own). The host judges `merge_shared` at each Go
  against the merge request's target as the forge reads it then, never at admission: if
  `merge_shared` is `ask`, if the merge request targets the default branch (including a shared
  branch's final merge request) or another Project's shared branch, or if another agent or chat
  without your words started the Merge, the Run asks you for the Go as usual. When a granted
  merge lands, the host writes a Manager log entry from its own records (with the merge sha, Run,
  head, forge evidence and **Revert the merge** as its undo, which starts `revert-merge` in the
  same Task via `manager_undo`) and attaches it to the Task's `target.merge`; a merge the forge
  refuses writes no merged entry.

A Manager refused for a grant at `ask` is told so, with nothing done, on every door: an act,
a proposal, a control or a front-door call. It raises an Escalation with what it wanted as an
option, and you pick. A Task kept on another Machine is judged by that Machine's grants for its
Project, and when that Machine cannot be asked the act is refused. Merging into the default
branch (`merge_default`), releasing (`release`) and staging (`stage`) are never a Manager's,
and no grant changes that: it is refused a question's shipping Go, an option or a question
marked with one of them, and the start of Release (other than a Merge alone with `ship: merge`,
which falls under `start` and is judged at its Go) or Stage, whose definitions name the grant
their start ships under. An agent, the Manager included, may set a grant to `ask`; only you, or
chat carrying your words, set one back to `own`. A changed grant is told to a live Manager.

#### Answering an Escalation

When a Manager needs your decision, its question goes to the Flock chat as urgent News.
A Task question also puts the Task under **Needs you**. A question about the Project
alone puts the Manager in **Waiting on you** without opening a Task.

The guided question shows what each choice would do. The recommendation comes first and
is preselected. Click your choice or press Enter with an empty composer to accept the
selection. You can also tell chat your choice in your own words. Only you or chat carrying
your words can answer. Collie runs only the chosen actions, once, as you, with the usual
checks. Choosing a Release offer gives that Release your Go.

The Manager log also shows the proposal id, hash and option ids. At a terminal, run
`collie confirm <id> --hash <hash> --option <option-id>`, adding `--words "…"` if you
want to tell the Manager why. A yes from an older client without a choice leaves the
question open and lists the options. For a destructive Escalation with no options, a
plain `collie confirm <id> --hash <hash>` still means yes. In either case,
`collie decline <id> --hash <hash>` settles it without running anything.

The question clears from News when answered. The Manager gets your answer and any words
you added, its original log entry records them, and a Task gets the answer as a Decision.

#### The Manager log

**Every act a Manager carries out on its own is one entry in its Project's Manager log**, kept
in the database of the host that keeps the Project. An act that applied and one that failed
are both kept, with its outcome; one refused for a grant is not, since nothing was done. Task
posts, commitments and following a Task make no entry; a Task Decision makes one, and so does
the Manager's own undo, which has no undo of its own. An act a Manager carries out on another
Machine, such as on a Run there, is logged on the Machine that keeps its Project; until that
Machine takes it, the entry waits on the Machine where it ran and is offered again when the
link is back, and that host's log says each time it was not taken; an entry it cannot read is
kept beside the others as `.unreadable`, never dropped. Each entry has an id (`log-<n>`), when, the act and what it asked, the grant it
was taken under, the Task or Run it was about, the Manager's why and evidence (`No reason
given` when it gave none), and its receipt: the request id, `applied` or `failed`, what
the host said, the Run it started or followed, the Tasks it filed and the Run's revision the
Manager was answered with. The why is also the reason on the Run's audit, over any reason
the act gave. A Manager's request is claimed on the host that carries it out before it acts, so
the same request asked again for the same act is answered with everything it answered the
first time (the Run, Task, Tasks filed, revision) and is not carried out again, unless that
attempt failed; one asked while the first is still being carried out, or already used for
another act, is refused before it does anything, whether it comes as an act or straight to a
Run's control. An exact retry of a successful act returns the saved answer even if the
Manager's grant has since changed. A new request or a retry of a failed act uses the current
grant. If that retry is refused, the request id still belongs to the failed act.
The host claims the whole batch before carrying out its first act. It answers an act as done
only after it settles the claim and writes the local entry together. If either write fails,
the request stays reserved. The host saves the outcome and dated entry separately so that
an exact retry, even after a restart, can finish writing the receipt and its original undo
without repeating the act. If the database also rejects that pending record, only the live
host has the outcome. After a restart a reservation with no recoverable result reports an
unknown outcome and blocks replay. Check the target before using a new request id.
Each act in a batch keeps its own time and entry even if a later act
fails. The host releases unused claims however the batch ends. A request the human, another
agent or the Manager of another Project already used on a Run is refused, so none takes over
another's hold or stop; a filing refused this way is answered as `failed` with the reason.

If an undo reports that it could not update the log, check the target before trying again.
The inverse may already have run even though the entry still offers the undo.

An entry whose act applied may carry an undo, which is what Collie carries out to reverse it:

- a start, a taken offer or a follow-up that started a Run: **Stop the Run**;
- a stop: **Resume it**; a hold: **Lift the hold**; a lifted hold: **Hold it again**, before
  the same Step when it named one;
- filing Tasks: filing each back, once, into the Project it was in before the Manager's first
  filing of it; a Task filed away and back to where it was has nothing to file back;
- adding a Schedule: removing it; pausing or resuming one: the other;
- starring a Project: unstarring it; unstarring one: **Star it again**.

Only what the Manager changed has an undo: a start that found its Run already going or
following the merge request, or under a request the human already started it with, a star of a
starred Project, an unstar of one not starred, or a hold, lift or stop of a Run already so has
none.

Anything else has no undo, such as an answer, a delivery, a new Task or a Decision: it has
already happened. `collie project manager <project> --undo log-<n>`, or
`manager_undo {project, entry}` from an agent or chat, carries out the undo as whoever asks,
under the same checks and grants as if they had asked for it themselves. An act carried out on
another Machine is undone there: the Machine that keeps the Project checks the grants, and
the other carries it out for it. It applies once:
asked again, or by two at once, the second is refused as already undone. The entry then
says who undid it, when and the receipt, and the Manager is told as consequential News, so a
paused or busy Manager reads it when it next can. An undo that does not apply leaves the
entry as it was and says why, as does one whose target has moved on or that would change
nothing: a Run already stopped or finished, which is refused before anything is closed; a Run
stopped, resumed, held or released by anyone since the Manager did (a control that failed or
changed nothing does not count); a Project unstarred or
starred again since; a Schedule paused or resumed again, or removed and added again under the
same name; or a Task filed again since, or a Project it would go back to that is archived, missing or
cannot be asked now, in which case none of the Tasks is filed back; they are filed back
together or not at all. Every edit
of the log, an undo included, changes the board's `log` marker.

`collie project manager <project> --log` reads 20 entries at a time, newest first by when
each act was done. An entry offered late from another Machine takes its place by that time.
With `--json`, `entries` holds the current page and `count` is the total across all pages.
The optional fields `next` and `older` appear only when more entries remain. Pass the entry
id in `next` to `--before <entry>` to read on. `older` counts the remaining entries. The host's
`manager` front-door call answers the same pages, and the Manager reads them at the end of
`collie_handover`, with `log_before`. The board's Project carries `log`: its newest entry's id,
the count and a revision. A rotated Manager's first message carries its grants and the newest 20
entries, with how many older ones were left out and which were undone.

**The Manager wakes on its Project's News.** The host judges only when something happens: a
News item about one of the Project's Runs is journaled, the Manager's turn ends, someone tells
it, or its check-in fires; nothing polls. A Decision or a consequential item is urgent: it
wakes the Manager at once, or at the end of the turn it is in. A routine or try-it item wakes
it only while it is warm (idle, its last turn ended under 5 minutes ago, routine set to
`warm`, and outside quiet hours); otherwise the item is held until the next wake. Each wake
carries everything held, up to a News batch with the count left out, starts the Manager first
if no terminal is live, and marks the items read for `manager:<project>` once core confirms
the turn, uncertain otherwise. Each wake is recorded in the Manager's journal,
`projects/<project>/manager/journal.jsonl`, which the host's `manager` front-door call
reads back with what is held and the policy.

The policy is set per Project with `collie project manager <project> --set`:
`routine=warm|next` (`next` holds routine items for the next wake), `quiet=HH:MM-HH:MM` in
the host's time zone (`quiet=none` clears it; urgent items still wake it), and
`check-in=off|30m|2h`. `--pause` stops its wakes and check-in until `--resume`, which wakes it
with what was held. `collie project tell <project> "<words>"` wakes it now with your words and
whatever is held; with no words it wakes on what is held.

**A Manager rotates instead of filling up.** A rotation waits for the turn in progress to end,
ends the terminal and starts a fresh session, whose first message says why and carries the
Project's handover (what `collie_handover` reports) and everything held. Each rotation is
journaled with when and its cause, and the Project on the board carries the last one. While
the Manager is paused a rotation waits for `--resume`, so it never hands over what is held:

- `size`: a turn ended with the context the session's own files show past
  `compact_at_tokens` (150,000 unless you change it). Claude Code's own auto-compaction is
  set at twice that, from 100,000 to 1,000,000, so the rotation comes first; a
  `compact_at_tokens` of 500,000 or more leaves Claude Code free to compact before it.
- `fallback`: before each wake, the host judges `[override or manager.agent,
  …manager.fallbacks]` against this Machine's [usage](#usage), as a Run's agent is judged,
  and moves the Manager onto the first entry with room. While it runs on a fallback the
  Project carries what it fell back from and why.
- `usage-returned`: an earlier entry has room again, so it moves back.
- `setting`: `--set` changed the agent it should run on.
- `asked`: `collie project manager <project> --rotate`, or `manager_rotate {project}`;
  at once if the Manager is idle.
- `started`: no terminal was live, so a wake started one.

**Each Manager's usage** is read from its harness's own session files (Claude Code, Codex, pi
and OpenCode, with the readers a Run's token ledger uses) each time a turn ends: only the files
written today and the newest, so a session from before today counts only for the context. The host's
`manager` front-door call answers with the agent chain, each entry with whether it runs and
why it has no room, the last 20 rotations, and today's turns, tokens (input, cache and output),
the current context and News items per wake.

**A check-in** is a Schedule named `check-in-<project>`, kept by the policy and listed on the
Schedules page. It wakes the Manager with what is held, or asks it to look at its live Tasks,
and starts no Run. In quiet hours, or while the Manager is paused, it does nothing and says
so as its last outcome. Turning the check-in off or archiving the Project removes it. A
Manager answers another Project's Manager with `manager_reply {to, words}`, which puts its
words in the Flock's News.

## What a run is for, and whether it got there

Every row carries a second line when it has something to say on it: what the run has to
prove (its [outcome](cli.md#outcomes)), how many pieces of evidence are still missing,
what is identifiably in its way, what became of its work, and the one command that moves
it on. The detail panel opens on the same four, above why the run stopped.

That ordering is the point. A board that says what a run is _doing_ answers a question
nobody has; what a human wants to know is what it is for and whether it got there.

The pane clock is **liveness** — an agent that has written nothing for a while gets a
nudge. The journal is **progress**: `collie run metrics <id>` reads what was actually
produced, and a changing pane is not on that list. The one number a harness reports about
an agent, its context size, is read at each work boundary for the compaction decision and
written to the same journal then — so the "largest context sample" in `run metrics` is what
the harness said at a boundary, not an estimate from the pane.

A run that failed and whose work someone then finished by hand says both things at once —
`failed · merged cego/collie!43 by mk`. The status is not edited to tidy the row: what
happened and what came of it are two facts, and losing either is worse than a row that
carries both.

A filter narrows what is drawn and never what is supervised. Every workspace is walked on
every tick, whatever the board is showing.

## Actions

Every action has a command: `collie run start` runs a workflow (with
`--task` it continues one), `collie run resume` picks a run that is still going back up,
`collie persona fork` and `collie workflow fork` copy a definition into your layer or this
project's, and `collie host restart` restarts the host. The run itself is not a pane: the
host runs it and the Control Plane renders what the host reports, so a run survives the
board closing and the terminal being detached.

### Keeping up with the default branch

Before every ticket after the first, and before every review round, `implement` fetches the
default branch. Where it has moved, Collie merges it into the Run's branch with a merge
commit and records `integrated <branch>@<sha>` in the Run's log. It never rebases and never
force-pushes. A merge also runs the project's [`.collie/dependencies.json`](#what-a-run-does-to-your-repository)
command, so the checkout has the merged head's dependencies; a command that fails parks
the Run with what it printed, and a resume runs it again before the merge counts. A checkout with uncommitted changes is left alone and handed back for the
builder to commit, and an unchanged default branch is skipped. A conflict at a ticket
boundary is the builder's next work: that ticket's prompt names the conflicted files and has
the merge finished first. Before a review, a merge step finishes it. Work goes on only from
an integrated checkout: what still stops the merge after two hand-backs stops the Run, and a
fetch that fails parks it until resumed. The reviewer diffs against the merge-base after the
integration, so it sees what will actually merge.

### Why a run stopped

`implement` sends a `blocker` or `major` reported by its builder to reviewers before
starting the next ticket. They review the tickets built so far; later tickets are outside
that review's scope. The same implementer fixes their findings, followed by another
review. Each rally is bounded to four rounds and stops on no progress or an unanswered
blocking dispute. Later tickets start only after the rally settles. When the last review
already covers the finished plan, it is reused; further work gets another review.

A reviewer can resolve a carried dispute by explicitly withdrawing the same finding with
a reason or confirming that it was corrected. Both the implement rally and a standalone
review's fix loop apply that decision. A clean verdict or an omitted finding alone leaves
the dispute unresolved. If the review still raises or disputes that finding, it remains
open despite a conflicting withdrawal.

The detail panel of a run that stopped opens with **Stopped**: one line saying why — the
review loop out of iterations or making no progress, a blocking finding the implementer
disputed, a last fix whose own account did not hold up, a stop someone asked for, or work
the run parked itself — a pane that would not take a prompt, a check that still fails, or none named, after its gate fixes,
a workspace that closed with its checkout gone — then which actions are safe right now. Where nothing recorded says why, it says that rather than guessing.

It is the same classification `collie run show` and `collie run wait --until attention`
return ([the CLI reference](cli.md#watch-a-run) has the codes), from the same function, so
the board and an agent driving the CLI cannot disagree. Reading it recovers nothing and
changes nothing: only `collie run resume` picks a run up again.

## Resuming a run

`collie run resume <id>` asks the host to pick a run up again. The host
re-enters the workflow's current code and reuses every Activity it has already finished, so
completed work and its Outputs are kept and never redone, a question still open is still
open, and an agent already launched is reattached to rather than started a second time. A
stop is cleared first; a run that parked on a pane is handed the same prompt by the same
agent; and a run whose module was missing and has been put back is registered again and
carried on, without restarting the host. On a run the engine is already working it changes
nothing.

A workflow edited in a way that changes its shape has no promise of a seamless resume, and
not every such edit can be detected: start a new run where one would not carry on. A run
an older Collie recorded is not read at all; `collie run start` begins the same work again.

## Hand-offs between runs

A Run knows about the long-lived agents of its **lineage** only: itself, the Run it was
started from or whose plan it builds, and so on up. Before any of them, a Run in a Task is
pointed at its Task's live Task chat (see
[Talking to Collie about a Herd](#talking-to-collie-about-a-herd)). An `implement` given a plan's
`runs/<id>/plan`, however it was started, asks that plan's planner;
another Run's planner or implementer, however recently it was started from the same place,
is never the one asked or handed work.

**A review, to whoever can act on it.** After the synthesis, `review` asks **What next?**:

For an MR, both fix choices require that you authored it or an open Task worked on its source branch.
Otherwise, the menu explains: **Collie never pushes to someone else's branch**.

- **Fix findings** — the live implementer of a Run this review was started from is handed
  them, where there is one; otherwise an implementer on this review's own run applies them
  as a fix round, `disputed` and all, and the fix is reviewed again at once. It works in the
  reviewed branch's checkout — the one that branch already has, or a new one cut from it —
  which becomes the review Run's own: your checkout is never switched under you, and
  `collie verify -- <command>` from its pane, which runs there, is recorded rather than refused. Where
  that branch has an open merge request, each round's commits are pushed to it, never
  forced, so its pipeline and the next review see them; not where it merges itself once
  green, and nothing is pushed where there is no merge request. A target with no branch to
  fix starts no fixer, and the Run's log says why. The rally goes on by
  itself until nothing blocking is left, it stops making progress, or four rounds have run,
  and then asks again. A hand-off offers **Review again** for when the implementer is done.
- **Fix findings in a full implement run** — starts `implement` with the review itself as
  the work source: `review.md` is the spec, the findings are the tickets, and the
  implementer works where the review was pointed — checking out the branch, or `glab mr
  checkout` for a merge request, so the fixes land on that MR's own branch and its merge
  request is updated instead of a second one opened.
- **Post** — only for a merge request target: posts the review's public rendering; a clean review offers **Post and approve `<short sha>`**.
- **Don't post** — the run ends with its findings.

**A plan that changes under an implementer.** `implement` reads its tickets again after
each one it builds, by name, so what is already built is kept, a ticket added, reordered or
edited since is built as it reads now, and one removed is not built at all. It is not told
about an edit while it is building a ticket. Each reading is recorded, so a replay after a
restart follows the lists that were read rather than reading them again.

**A decision the plan does not cover.** The implementer's prompt names the live planner's
agent and pane and tells it to ask there rather than stopping. Which planner is live is read
again for each ticket, so one that has gone is never named. Where nobody can answer, the
same prompt tells it to decide and record the decision under `assumptions`. The reviewer is
shown each one, and each is listed in the merge request for you. It asks for one authority:
an answer in the pane, or the answer written into the ticket and the pane saying only that —
because an implementer that builds a pane answer while the file says something wider
believes it is done.

**Each acceptance criterion answered.** A ticket's checkboxes under its Acceptance criteria
heading are its acceptance criteria. The builder's Output says how each is met, by the test
or the file that shows it, or why it is not. One left unanswered or not met goes back to the
builder before any reviewer starts. What is still unmet after two tries is asked about:
amend the ticket and hand it back, or stop the Run.

## Reviewing someone else's merge request

A merge request target carries its project, not just its number:
`mr:<host>/<group>/<project>!<iid>` on GitLab, and `mr:github.com/<owner>/<repo>#<n>` for a
GitHub pull request. Paste either forge's URL and the project comes from the URL; type
`owner/repo#30` and it is that GitHub repository's; type `!42`, `#42` or a bare `42` and it
is the merge request of the checkout you are in, in that checkout's forge. The target menu
offers the current branch's open merge request or pull request and, where it has none,
your own open ones. The reviewers are handed the forge's own commands — `glab mr diff` and
`glab mr view` on GitLab, `gh pr diff` and `gh pr view` on GitHub — with `--repo`, so no
checkout of that project is needed: you can review and comment on a colleague's change from
a folder that is not a git repository at all.

An older bare target such as `mr:42` still means GitLab. Posting or preparing delivery
from a GitHub checkout refuses that target. Use `#42` or the pull request URL there.

**Post** puts the review on the merge request as one note per round, including after
a host restart. The note is rendered from the public summary and the findings not marked
internal. `review.md`, the findings JSON, the board, and the rally retain every finding. An
internal finding concerns Collie's own process; a public concern cites the repository's own
rules in ordinary words. With no public findings, the note says there is nothing to fix.
The note names the reviewed head and ends with a hidden marker naming the Run, the round
and your forge login, which Collie reads to find it again and no reader sees. The host
checks the public rendering before posting; a refusal brings back the menu with its reason.
Reviews of an MR no Run built raise no finding about missing failing-first evidence.
If the head changes while the reviewer reads the change, the Run fails before offering
to post. Start another review of the new head.
When no open or disputed findings remain, including internal ones, the menu offers
**Post and approve `<short sha>`**. Approval follows
the post as a separate act. On GitLab, the approval request carries the reviewed `sha`,
which GitLab rejects atomically if the head has moved.
On GitHub, approval names the reviewed `commit_id`. Collie checks the head before and after
approval, and attempts to dismiss the approval if the head moved or cannot be read afterward.
GitHub cannot atomically guard the head: approval can briefly stand during a racing push.
If dismissal fails, stale approval can remain active and satisfy merge requirements despite
the failed Run. The card names the review to dismiss and reports that it may still be active.
An approval refusal ends the Run with its reason on the card and is not retried.
If the host stops during approval, recovery reports an uncertain outcome and sends no
second approval or dismissal request. Inspect the forge before starting another review:
the approval may already be active.
With findings left, **Post** sends only the note. It refuses a merge request assigned to
you, on either forge: those findings are yours to fix. On GitLab, that comparison uses
your login on the target's own host.

**Review again** carries the earlier findings, with stable ids and their
[Finding status](../CONTEXT.md), into the next review. The reviewer reads the interdiff
since the last reviewed head, or the full diff after a force push. The next note lists
new findings and status changes, with unchanged open findings listed by id only.
If GitLab collapses or omits a file's interdiff, the review refuses the incomplete input
and names the affected files.
An unchanged, previously posted ledger posts nothing. Findings you chose not to post
still appear in full when you first post them. Fixed and obsolete findings stay in the record;
obsolete means the finding no longer applies, not that its bug was fixed.

### Following it to an approval

With **Follow a reviewed merge request to approval** (`review.follow_through`) on, a review
of a merge request follows it until it merges or closes. It asks you about approval and
maintained disputes. It is off unless you turn it on. There is one such Run per merge request and
forge login: starting it again, from the CLI, chat or the board, answers that Run and says
it already follows the merge request.

A new start after that Run finishes starts a new review, including for a reopened merge request.
If the forge cannot establish your login, admission refuses rather than starting an unclaimed duplicate.

With the setting on, each merge-watch round also lists your GitLab review requests.
Each starts a Follow-through, except for merge requests you authored. Starting the same
merge request by hand returns that Run.

Paired Machines may use the same GitLab account, so only one of them takes review requests:
the Machine whose host name **Machine that takes review requests** (`review.intake_machine`)
gives, ignoring case, matched on the whole name first and then on its first label (`VM-MK`
is `vm-mk.example.com`; where two share a first label, the first of them by name). When the
setting is empty or names no Machine, it is the first by host name of this Machine and your
paired Machines. A paired Machine that is up is known by the host name it reports; one that
is away, by the name you gave it when pairing, so name a Machine by its host name.

Only the intake Machine lists your review requests. Before it starts a review it asks every
paired Machine that is up whether it already started one for that merge request, and starts
nothing when one did or could not answer; the next round asks again. While the intake Machine
is away the others start nothing: each names in its News, once per review request, the request
that waits, and it starts on the intake Machine when that is back. Moving the setting while a
round is running can start a review on both Machines once.

Pairing does not share logins: sign in to GitLab on the intake Machine itself, or its
review requests wait unseen. `collie doctor` there shows whether it is signed in.

The repository must have one matching checkout under your [Projects root](../CONTEXT.md).
If none matches, News names the repository to clone there; the next round tries again.
Exactly one saved workflow in that checkout must declare that it follows this setting.
If several do, News names them, and you can start the one you want by hand.
GitHub review requests do not start Runs automatically.

You can hand in a Slack message permalink as the review target, or give `--input slack=<permalink>` beside an MR target.
The message must link exactly that merge request. Both routes join the same Follow-through as its MR URL.
Otherwise Collie searches your Slack for one top-level message linking the MR, from its creation onwards.
Zero or multiple matches add no reactions, and the card says why: **No Slack reaction: no Slack message found**, or **No Slack reaction: 2 messages mention it**.
The correlated message gets your `:eyes:` when review starts, `:memo:` when findings are posted,
and `:white_check_mark:` once the forge confirms your approval. Replay adds only missing reactions.
A broken or under-scoped Slack sign-in leaves the review running. While it waits on the author, the card names the missing reactions and says to sign in again; the next round retries.

**Improve** is a selecting offer over open or disputed findings at the current head on an MR
you authored or a branch of one of your Tasks. Pass explicit finding IDs through the CLI
(`collie run action <run> improve --input 'findings=["F1","F2"]'`), chat (`take_offer`), or
the Desktop Findings pane; a direct legacy `review-improve` start without IDs uses only the
remaining actionable findings at that head. It runs a first fix even when only minor
findings are selected, fixes only the selected entries, and preserves every unselected
finding's ID, judgement, head and note in the resulting ledger so it stays available for a
later Improve or Dismissal. Subsequent rounds stop when nothing blocking in the selection
remains. It hands work to the Task's live implementer, or runs the Fix rally in the reviewed
checkout and pushes there. The Follow-through reviews the new head independently. Without
one, Improve runs an independent review after the push, and any unselected findings still
open hold the card until taken or dismissed. Only one Improve runs at a time on a change;
another invocation or direct start names the one still going. On another person's branch it
is unavailable: **Collie never pushes to someone else's branch**.

Each round reviews the merge request's head in a detached checkout Collie keeps for the
Run and resets to that head each round. A stopped Run keeps its checkout so an interrupted
round can resume. It posts
one signed note when the findings changed since the last one posted, then waits on the
author with no agent running: a new head, a comment from outside this Run, or the head's
pipeline ending starts the next round, as a [Watch](../CONTEXT.md) does. If the head moves
while the reviewer reads it, that round posts nothing, and the next round reviews the newer
head with the findings carried over. If the merge request merges or closes before that
round's own head check, the round is finished and the Run fails naming the state, having
posted nothing.

A reply in a posted finding's thread, or naming its id, reassesses only the findings it
touches. The reviewer gets every reply to those findings, labelled human-typed or
Collie-signed with its signing Run. A signed claim such as “Fixed in `<sha>`” still has to
be checked against the code. Replies arriving with a new head go into one full round.

When the reviewer maintains a dispute, it posts one rebuttal. Another reply on that
dispute asks **Keep `<finding>` (no approval)** or **Drop it (approve `<sha>`)**.
Keep waits for a new head without further rounds or replies. Drop records your choice;
if no other finding blocks approval, it approves the pinned head. Further comments on
a finding you dropped do not reopen it at that head.

When nothing open blocks and nothing is disputed, it asks **Approve `<mr>` at `<sha>`?**.
**Approve** approves that head, as **Post and approve** does, and the Run goes on waiting;
**Not now** waits without approving. A push while the question is open withdraws it: the
next round reviews the new head and asks again, and the old head is never approved.
A head you already approved is not asked about again. Merged or closed finishes the Run.
Turned off while it waits, its next round goes back to the menu above. A Hold while it waits
starts no round and posts nothing until you let it go. A network failure, rate limit, or
server error parks the Run with `forge-unavailable`; Collie rechecks the merge request and
resumes automatically when the forge answers again. A note accepted before the failure is
found by its signature on recovery, so it is not posted twice. A forge refusal remains a
fact for you to act on.

Its card says, in turn: **Reviewing, round N.** at the head being reviewed; **Waiting for
@author to change `<mr>`.**, with **approved at `<short sha>`** once approved, which is never
overdue; the approval or keep/drop question, when it is Needs you; and `<mr> was
merged` (or closed) when it finishes.

Fixing one is a different matter. A fix round is an `implement` run, and a mutating run
works in a checkout of its own branch, cut through git from the repository it is asked in. The fix round works on the merge request's source branch, or the
pull request's head branch. So a review of a merge request in another project, or from a
directory that is not a checkout of it, will review and comment fine, but chaining into
`implement` from there stops and says so instead of building in the wrong repository, and
**Fix findings** is refused the same way, with the menu back. Clone that project and start
the fix round from there.

A step pointed at a merge request needs its forge's CLI installed (`glab` on GitLab, `gh` on
GitHub) and a login its host accepts: Collie asks the forge who the CLI's token belongs to.
No token, a 401, or a 403 saying "Bad credentials" parks the Run as `login-missing`, for you to log in again; a forge that
cannot be reached or fails to answer parks it as `forge-unavailable`, which clears by
itself. In a directory that is not a checkout there is no branch and no
working tree to review, so the target menu is one entry — **Type it…**.

## Releasing a merge request

`collie run start release --input mr=<target>` — or **release** from the board's start menu —
takes one merge request the rest of the way once you have said go. The target is the
same as a review's ([above](#reviewing-someone-elses-merge-request)). Start it as soon as
the merge request is open: the Run proves the head with its checks, then waits at no token
cost until the merge request is approved, every external comment is answered, and it is
green and mergeable at that head. Its card says what it is still waiting for, and a push
to the branch is proved again before anything is asked.

An `implement` Run starts one for you. Once its merge request is open, it asks **What
next?**: answer **Release** from the card's answer menu, Desktop, chat or `collie run answer
<run> Release --decision next`, and the release runs as its child, in its checkout and held
to its Checks. **Stage** starts a Stage Run of the unmerged merge request as its child, in
the same checkout, and waits for testing to end. The Stage child's result or failure reason
is recorded, then **What next?** is asked again with **Release**, **Stage** and **Finish**,
as `next-2`, `next-3`, and so on. A failed Stage child still returns to that question.
**Finish** ends with the merge request URL. `then=finish` and `then=release` ask nothing;
`then` has no `stage` value, so an unattended Run never holds stage for testing.

A succeeded implement Run whose merge request is still open offers **Release** and
**Stage** in the card's Actions, through `collie run action`, and in chat, so it can be
released or staged later: "release it" or "stage it" takes that offer.

A reviewer's comment is taken up as it comes: the Run's agent fixes what holds and
pushes, or disputes it, and Collie replies on the forge with the commit or the reason. An
external reviewer is a person other than the login Collie works as on the forge, so your
own comments, bots' and system notes start nothing: to tell the Run something, steer it
(`collie run steer <run> "<words>"`, or from the card) rather than commenting. Collie
never resolves a thread; that stays the reviewer's. A check that fails on a pushed head
goes to a fix round, and four of them in a row park the Run for you to repair and resume.
A confirmed conflict with the merge request's target also goes to the fixer. It merges
the actual target branch into the source, preserves both branches' work, and plain-pushes
the repair. Collie then proves the pushed head before asking a fresh release go. Four
unsuccessful conflict repairs, or a repair that leaves the remote head unchanged, park
the Run with the reason; repair it and resume to have Collie read the forge again.

Failed CI during Review wait also goes to that agent, with the failed head, pipeline or
check name, and available forge URL. Local Checks passing, or having none, does not clear
a remote failure. Proof fixes and CI repairs share four rounds until the merge request
is ready, including returns through Review wait. No remote progress or four unsuccessful
repairs parks the Run with the failing head and pipeline. Repair the branch or recover CI,
then resume: Collie reads and proves the current head without repeating completed repairs.
Approval alone, running or unknown CI, and other forge blocks keep their normal waits.
Target conflicts are repaired first; moved heads are adopted and proved before CI repair.
A repaired head needs a fresh go after proof, green CI, approval, and answered comments.
A failure after a go returns its claim and rolls pre-merge stage back where required.
Hold and Stop still prevent further work; recovery after merge is unchanged.

To have it ask before it shares the merge request with your team, turn on
`release.share_for_approval` and name your Slack channel in `release.approval_channel`
under Settings ([Your defaults](#your-defaults)). While the merge request waits on a
teammate's approval, the Run asks **Post for approval** or **Wait for changes**. Check the
merge request first: **Post for approval** has its host post it as you, through [Slack](#slack),
linked by its forge title and nothing else. It appears under your name, with Slack's own
attribution line beneath, reported as "Sent using Collie"; Collie cannot change or remove it.
The host checks with Slack that the token is yours before it posts, and never posts as a bot instead.
The Run's log keeps the message's permalink.
If the permalink cannot be read, the log says why; the message still counts as shared.
A post Slack refuses is logged with Slack's reason and not tried again, and the Run continues to its review wait.
Without a working Slack sign-in, such as on a Machine without Desktop, it asks you to share the merge
request yourself, says why on its log, and shows its address to copy.
**Wait for changes** posts nothing and asks again once the head moves.

Then it asks **Release** or **Finish**, naming the head and who approved it. **Release**
claims the repository, merges at exactly that head and tags the package; the Run ends
only once the tag is on origin and its pipeline has finished and succeeded. **Finish**
leaves the merge request open. Answer it from the card, Desktop, chat or
`collie run answer <run> Release --decision go-1`. A merge request that is set to merge
itself once green is refused at the start with why.

An application has two ways to stage, each offered where its pipelines deploy to stage:

- **Stage the merge request** deploys the merge request's own head to stage, unmerged, for
  you to test. Collie reads from the forge that its stage jobs passed and stage carries
  that head, and asks **`production`** while the Run holds the claim: **Send to
  production** merges at that head, tags and plays production with no further question;
  **Leave production to me** merges and tags, and you play production; **Finish** merges
  nothing and rolls stage back. A stage that fails, or a comment that arrives while you
  test, rolls stage back, gives the claim back and goes back to the wait, through a fix
  round or the comment's round, and go 1 is asked again. Choose it to test a change on
  stage before it reaches the default branch.
- **Merge, tag and stage**: Collie merges, the agent tags and the tag's pipeline deploys
  to stage, and Collie reads from the forge that stage carries the merge and that the
  production jobs wait for somebody to start them. Then it asks a second go,
  **`production`**: verify stage, then answer **Send to production**, and the agent plays
  exactly the production jobs it named, or **Leave production to me** and play them
  yourself. A stage that fails after the merge is rolled back to what production carries,
  and the Run fails with the merge standing: the fix is a new merge request. Choose it
  where the review was enough and stage only has to check the release.

Either way the Run holds the claim until the forge shows production carries the merge. The
claim is Helle's: a repository Helle has a project of its own for, by its name in whatever
group Helle files it, claims that project alone; one without, such as a monorepo, claims each
project of its group that an application it deploys or a deploy job's name names; and a
`.collie/helle.json` names them instead, whatever the repository is. An
application whose pipelines deploy nothing to stage is refused at the start. If a Run fails after
it merged, **Release again** tags what it merged rather than merging anything again, and
asks the second go afresh ([`release`](workflows.md#release)).

## Staging a merge request for testing

`collie run start stage --input mr=<target>` — or **stage** from the board's start menu, or
"put !355 on stage" in chat — puts one open merge request's head on stage for you to test,
unmerged, and nothing more. It does not wait for an approval, answered or resolved
comments, a green pipeline or mergeability, asks for no go and runs none of the Run's
checks: the stage checks of a merge request's pipeline run after its stage deploy anyway.
It never merges, tags, pushes, posts or plays a production job. The target is the same as a
review's, and the Run joins that merge request's Task.

A merged merge request is refused, because its stage is its release's, and so is a closed
one, a package, or an application whose merge request pipeline deploys nothing to stage.
Otherwise it claims in Helle every project the stage deploys under, as a release does,
plays the merge request pipeline's stage jobs at the head, and reads from the forge that
every stage environment the pipeline deployed to carries it. Where a teammate holds some of
those projects, it first asks **`claims-1`**: **Wait for all** queues for them, **Stage
what is free** stages only the applications whose projects nobody else has, leaving the
teammate's stage environments as they are, and **Finish** stages nothing. Then it asks
**`staged-1`**, naming the head, the stage jobs at their addresses, any application left
off and the claims it holds, while stage is yours to test:

- **Done** rolls stage back, proves it off and gives the claims back.
- **Stage again** stages the merge request's head as it is now, keeping the claims.
- **Leave it on stage** gives the claims back and leaves stage as it is.

A stage that fails is rolled back and its claims are given back; the Run fails saying what
failed and offers **Stage again**. A rollback the forge cannot show fails the Run and keeps
the claims ([`stage`](workflows.md#stage)).

## Your defaults

`~/.collie/user/config.json`, beside your own workflows and personas, all keys optional:

```json
{
  "harness": "claude",
  "model": "opus",
  "effort": "high",
  "max_iterations": 5,
  "handoff_timeout_ms": 7200000,
  "quiet_ms": 600000,
  "idle_close_ms": 3600000,
  "memory_hold": 10,
  "cpu_hold": 1.5,
  "check_concurrency": "auto",
  "board_quiet_ms": 300000,
  "run_model": true,
  "compact_at_tokens": 150000,
  "claude_auto_compact_window": 300000,
  "notifications": { "run-done": false },
  "proactive": true,
  "models": { "opencode": ["mycorp/local-model"] },
  "fallbacks": ["codex", "pi/openai-codex/gpt-5.6-sol"],
  "trust": "auto",
  "permissions": "auto",
  "gitlab_host": "gitlab.cego.dk",
  "chat_harness": "claude"
}
```

Three more keys are what a shipped workflow asks this installation rather than assuming:
`"gitlab": {"assignee": "<user>"}` is who a GitLab merge request is assigned to — whoever
`glab` is logged in as when it is unset — and `"github": {"assignee": "<login>"}` is the
same on GitHub, defaulting to whoever `gh` is logged in as; one forge's is never used on
the other, so `mk` on GitLab is never assigned as `mk` on github.com. `"linear": {"team": "<team>"}` is the team `renovate`
files its checklist with, and `"renovate": {"logs": "<where and how>"}` is a sentence
naming where this installation keeps its application logs, for a stage deploy that has to
be debugged. Leave any of them out and the workflow asks, or works from what the pipeline
itself can tell it.

`release.share_for_approval` ("Ask before sharing a merge request for approval", off until
set) and `release.approval_channel` ("Slack channel for approval requests") are under Settings' Runs.
Sign in to [Slack](#slack), then pick one of your channels by name; Collie stores its id.
They nest in config.json as `"release": {"share_for_approval": true, "approval_channel": "C0123456789"}`.
Earlier `#name` values are retained and used as written until picked again. Turned on with a
channel, a release Run waiting on a teammate's approval asks you whether to post its merge
request there ([Releasing a merge request](#releasing-a-merge-request)); turned on with no
channel, it says so on its log and shares nothing.

`chat_harness` is which native chat the Home opens with, `claude` or `pi`. It is
independent of `harness`, which is what runs your work, and it is a preference for the
**next** launch rather than a switch: see
[Talking to Collie](#talking-to-collie-about-a-herd).

Before an agent opens a pane, its model and effort are checked against its Machine's
[Harness catalogue](cli.md#models). A refusal names the Machine, what was asked, and the
models or efforts it reports. A successful reading replaces the built-in model patterns
and effort levels. `models.<harness>` adds a model the Harness leaves out, with the table's
effort levels. If the Harness cannot be read, Collie uses its table and configured
additions; a refusal says "from Collie's table" and why. An uninstalled Harness is refused.

A pinned default is checked as its pinned model; other defaults stay with the Harness.
If the catalogue identifies the native default, its effort levels are checked.
Otherwise an effort is accepted when any reported model of that Harness takes it.
These checks also apply to fallback candidates and the Flock chat on this
computer. See
[Authoring](authoring.md#harnesses-models-and-effort) for what each harness accepts, and
[Permissions](#permissions-auto-by-default) for what `permissions` decides.

`fallbacks` ("Fall back to" under Settings) is where work goes once the agent it would run
on has used up its **Subscription**
([ADR-0049](adr/0049-work-goes-to-an-agent-with-usage-left.md)): the first of these with
usage left, in order. An entry is a harness, which runs that harness's own default model and
so never goes stale, or `harness/model`, split at the first `/`, so
`pi/openai-codex/gpt-5.6-sol` is pi on that provider's model. An entry naming a harness
Collie has no adapter for is refused when you set it; a model is checked only when the entry
is used, and one that does not resolve is skipped, with a line in the Run's log saying why.
An entry that draws on the same Exhausted Subscription — pi on `openai-codex` once ChatGPT
is out — is skipped too. The effort the work asked for comes along where the harness takes
it. Empty, the default, keeps today's behaviour: the work starts on its preferred agent, and
the Run's record says when its Subscription resets. It is shared across the Flock like every
setting, and read at every choice, so an edit reaches the next agent. If an agent has run
out and no fallback has room, Collie checks again each minute while waiting for its Output.
Adding a usable fallback then moves the unfinished work to it automatically. The Run's record and
`collie run show` say which agent each step landed on, as in
`codex/default (fell back from claude/opus: session 100%, resets 15:45)`, and the Run's log
gets a line when it happens. Before anything moves, each launch also works out, by the same
chain, where its work would go were its Subscription spent then: a card names it under its
sentence, `Falls back to codex/gpt-5.5 high`, and `collie usage` adds a line per live agent
of an unfinished Run, `fallback <agent> of <run> is on claude/opus xhigh, falls back to codex/default`
(`fallbacks` under `--json`). Nowhere to go, and nothing is named. The agent that ran out is stopped first, listed by core or
not, and its successor starts only once it is **Quiet**; one that will not stop parks the
work, naming its thread, turn and server, and a resume tries again. Usage never refuses,
holds or delays work: only an agent that may still be writing does.

`notifications` turns a kind of toast off: `{"run-done": false}`, and a kind left out is on.
The host raises one when a run finishes (`run-done`), fails (`run-failed`), asks you
something or parks until you act (`needs-you`, as where an agent's Output could not be used
after its repair), gets a parked run moving through a Heal before it needed you
(`run-healed`), or records a merge request it opened
(`mr-opened`); when a card is something you could go and try (`slice-ready`); and when
Collie corrects a run's drift by itself (`correction-sent`) or gives up on it
(`drift-unresolved`) — each once per run and thing, however often the work is replayed or
its host restarts. Its title is the repository and what the task is called —
`collie · Offer banner fix finished` — or the run's id where it belongs to no task.
When a Machine's Connection login expires, breaks or disappears (`connection-broken`), the
host raises one per [Connection alert](#connection-alerts) episode instead, titled by the
Connection, such as `Slack Connection broken`, with the detail and the fix as its body.
The host sends each toast to every Desktop connected to it, over a paired link too, and
Desktop shows it as an OS notification whose body starts with the Machine and the Run
(`vm-mk · run-1a2b3c4d`), or the Machine alone when no Run raised it. Clicking it does
nothing: the shell reports no click. With no Desktop connected the toast is dropped, not kept
for one that connects later; Slack, where it is set up, still gets a Run's toast, except one
about the Slack Connection. A Connection alert's toast goes to Desktop only.

`max_iterations`, `handoff_timeout_ms` and `quiet_ms` are still read and shown under
Settings, but a run of a workflow module consults none of them: `implement` carries its own
ceiling of four review and fix rounds, there is no hand-off between runs to time out, and no
quiet agent is nudged.

`idle_close_ms` is the idle threshold for a finished Run's agent, counted from the Run's
finish where it went idle before it. An hour by default; 0 disables idle cleanup.
A message you type into a Claude agent restarts its idle time.

`memory_hold` ("Hold new work below free memory") is the percent of this Machine's total
memory under which it is [Short of memory](#short-of-memory). 10 by default; 0 means never.

`cpu_hold` ("Hold Checks at high CPU load") sets the one-minute load per effective core
at which [Checks wait for CPU](#waiting-for-a-check-slot). It takes a positive number
(default `1.5`) or `off` on this Machine alone.

`check_concurrency` ("Checks at once") is how many Checks this Machine runs at once:
`auto`, the default, or a whole number of at least 1. It is this Machine's own and is not
shared with the Flock. See [Waiting for a Check slot](#waiting-for-a-check-slot).

`board_quiet_ms` is how long a running run's directories — its own, its agents' and its
evidence — may go unchanged, with no agent of it working and no check running, before its card
reads `…but silent for 9m` and takes the quiet edge. Five minutes by default. Nothing is
nudged and nothing is given up on — it is shown, so a hung run is visible before you notice
by accident.

`board.done_days` ("Days in Done", under Settings' Board) is how many whole days a Finished
Task stays on the board after its Runs last worked, before it is archived: at least 1, and 1
by default. It is written `"board": { "done_days": 3 }` in `config.json`, and typed in days.
Lowering it immediately archives Seen Finished Tasks older than the new limit. Unseen Tasks
stay until you see them. Raising it leaves archived Tasks archived.

`run_model` ("Run model", under Settings' Board) is whether the host keeps every Run in
memory and serves the board from that [Run model](../CONTEXT.md). On by default; `false`
reads every Run from disk again on each change, as before the model, and takes effect when
the host next starts. It is there to turn the model off if it misbehaves, for one release.

`compact_at_tokens` is where compaction between pieces of work kicks in, and
`claude_auto_compact_window` is where Claude Code compacts by itself: 300000 tokens until
set, `auto` for the model's own window, or a whole number from 100000 to 1000000. It is
Claude Code's alone; Codex, OpenCode and Pi are passed nothing. See
[Compaction between pieces of work](#compaction-between-pieces-of-work).

`agent_profile` is what the agents Collie launches get beyond Collie's own setup, per role.
See [What Collie's agents get](#what-collies-agents-get).

`claude_subagents` controls native Claude delegation for managed Run agents.
See [Claude subagents](#claude-subagents).

`role_tools` says which of Collie's tools each agent is offered: `all`, the default, or
`role`. See [Collie's tools per role](#collies-tools-per-role).

The `inline_plan`, `agent_sessions` and `slice_path` settings are gone: every implement Run
plans a source that is not a plan and builds each Slice on an agent of its own. A value one
of them still holds is read past.

`output_submit` says how an agent hands in its Output: `file`, the default, or `tool`, which
also offers it the `collie_submit` tool. See
[Having an agent do the work](sdk.md#having-an-agent-do-the-work).

`gitlab_host` is the one GitLab this Machine works against, `gitlab.cego.dk` unless you
change it under Settings, which refuses anything that is not a host name. `collie doctor`
checks glab's login, the token and `git push` for that host alone, and `collie onboard` logs
in and pushes to it; another host glab knows is named in a note and never counts against
the Machine. `GITLAB_HOST`, or `--gitlab-host` on either command, overrides it for one run.

## What Collie's agents get

An agent Collie launches is a fresh harness in a pane, so it would otherwise pick up
everything your own sessions do: every plugin and persona, every connector, your global
`CLAUDE.md`. `agent_profile` says what a managed agent gets instead, per role, without
touching your own sessions or config files. It is one shared setting, edited as JSON under
Settings in Desktop, or with
`collie settings set agent_profile '<json>'`, and the latest edit reaches every Machine.
Empty, which is the default, launches agents exactly as before.

```json
{
  "*": {
    "env": { "PONYTAIL_DEFAULT_MODE": "off" },
    "claude": {
      "enabledPlugins": { "ponytail@your-marketplace": false },
      "claudeMdExcludes": ["/home/you/.claude/CLAUDE.md"],
      "hooks": {
        "PreToolUse": [
          {
            "matcher": "Bash",
            "hooks": [{ "type": "command", "command": "~/bin/no-substitution" }]
          }
        ]
      }
    }
  },
  "implementer": {
    "env": {
      "PONYTAIL_DEFAULT_MODE": "off",
      "DEPLOY_TOKEN": { "file": "~/.secrets/deploy-token" }
    },
    "claude": { "disableClaudeAiConnectors": true }
  }
}
```

These are one operator's choices, shown as examples rather than defaults: the persona
plugin's mode off for managed agents, the persona plugin itself off, claude.ai connectors
off for roles that need none, `~/.claude/CLAUDE.md` excluded, a `PreToolUse` guard that
refuses command substitution because CrowdStrike flags it, and — should the security
runbook find tools printing tokens — a second guard against the commands that print them.

- **A role's own entry, else `*`.** A role with its own entry gets only that one; the two
  are not merged.
- **`env`, for every harness.** Each name is a value, or `{"file": "<path>"}` for a value
  held in a file. Collie types `export NAME='value'` into the agent's pane before the
  harness starts; for a file it types `IFS= read -r NAME < '<path>'`, so the shell reads
  the value and Collie never sees or types it. The value is the file's first line. `~` is
  that Machine's home, and each Machine keeps its own file at that path. The server Collie
  starts for a Codex or OpenCode agent runs the same lines first, so its tools see the same
  environment.
- **Claude starts in Code Mode.** Collie launches every Claude agent, and the Flock and
  Project chats when Claude is their harness, with `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`
  and accepts Code Mode's caveats for you (for Run agents, along with the directory's trust;
  see [Trust](#trust-the-first-run-in-a-repo); under `trust: never` Claude asks in the pane).
  Set the variable to `0` in a role's `env` for Run agents, or in the login shell Desktop
  starts from for chats, to launch without it.
- **Codex starts in Code Mode.** Collie starts every Codex agent, and the Flock and Project
  chats when Codex is their harness, with `-c features.code_mode=true`, so Codex can call
  several tools from one script. Codex marks the feature as under development. Set
  `COLLIE_CODE_MODE` to `0` in a role's `env` to launch that role's Codex agents without
  it; for the chats, set it to `0` in the login shell Desktop starts from. Codex's own
  `config.toml` cannot turn it off, because `-c` overrides it.
- **Pi starts in Code Mode.** Collie starts every Pi Run agent with `--tools +codemode`, and
  Desktop's Flock and Project chats with `-e builtin:codemode` (alongside `--tools *`).
  Set `COLLIE_CODE_MODE` to `0` in a role's `env` for Run agents, or in Desktop's login
  shell for chats, to launch without it.
- **OpenCode starts in Code Mode.** OpenCode v2 enables its built-in `execute` Code Mode
  tool by default for both Run agents and Desktop chats, so Collie passes no extra flag;
  disable `execute` in OpenCode's own agent permissions if you want it off.
- **Antigravity has no Code Mode.** `agy` does not expose a Code Mode option, so Collie
  passes none.
- **A secret is never a literal.** The setting is shared with every Machine, so a value
  that looks like a credential is refused with the reason, and is held in a file instead.
  A file that is missing, or not mode `0600`, stops that agent's launch with its path and
  the problem, never its contents; fix it and resume the Run.
- **`claude`, for Claude Code only.** `enabledPlugins`, `skillOverrides`,
  `claudeMdExcludes`, `disableClaudeAiConnectors` and `hooks` are merged into the settings
  file Collie passes with `--settings`, Collie's own hooks first. `disableAllHooks`, which
  would switch Collie's hooks off, and any other key are refused with the reason. Codex, Pi
  and OpenCode take `env` only.

A Claude agent working inside the Collie directory (`~/.collie`, or `COLLIE_DIR`), as in the
default `worktrees_directory`, never loads that directory's `CLAUDE.md`, `CLAUDE.local.md`,
`.claude/CLAUDE.md` or `.claude/rules/`. Collie adds them to `claudeMdExcludes`, ahead of any
exclusions in your profile. Those files are not any project's instructions. On a Machine still
installed as a clone of Collie, `~/.collie/CLAUDE.md` imports `AGENTS.md`, and Claude would ask
in each new worktree whether to allow that external import. Claude still asks about every other
import from outside a project.

For Claude Code 2.1.129 or later, a Run's agent lists unnamed user and project skills by
name only, saving their descriptions from each context. Skills named by a
`{{skill:name}}` reference in the persona or first prompt, or by a Step's `skill`, keep
their full descriptions. Every skill remains available to invoke or read when needed.
Skill bodies load on use; Collie doesn't preload them to shorten the catalogue.
This includes legacy Markdown commands in your Claude config directory's `commands/`
and project `.claude/commands/` directories, including nested commands such as `frontend:component`.

Your `skillOverrides` choices in user, project, local and `agent_profile` settings take
precedence. Collie also preserves skills' invocation restrictions. Claude discovers
project skills above the launch directory and can share settings with a worktree's main
checkout; Collie accounts for both when selecting overrides.
Use `"on"` in your settings to keep a particular description, or set it in a role's
`agent_profile` overlay for managed agents only.

This selection runs at each launch, relaunch and recovery. Claude's own compaction
continues with the same session settings. Plugin and bundled skills, other harnesses and
Home chat keep their existing behavior. Older or unknown Claude versions keep the full
catalogue, with the reason in the Run's agents log. Selection also stays inherited when
the profile holds `CLAUDE_CONFIG_DIR` in a file, whose value only the launch shell reads.
No installed skill or live settings file is changed. See
[Claude's visibility settings](https://code.claude.com/docs/en/skills#override-skill-visibility-from-settings).

The shipped `implementer`, `generalist` and `investigator` personas tell their agent that
a stack it brings up to test — containers, compose projects, workloads in a local cluster
— outlives it: to bring up only what the test needs, take it down once that testing is
done unless you asked to keep it, and say what it left running. Collie cannot see a stack
in a cluster, so it neither records nor tears one down.

Every agent Collie launches is given the `every-agent` persona after its own, and the Home
chat is given it after its own prompt. It says that work which cannot be wrong, a
**Tautology**, proves nothing: a builder makes none, and a reviewer or judge raises each one
it finds. It also holds the code comment rules. Fork it like any persona to change what
every agent is told; [authoring](authoring.md#every-agent) says how.

### Which agent does a Run's work

An implement Run starts one builder, `build`, which plans where the source is not a plan
and builds Slice 1. Each later Slice is built by `build-<ticket>` (the ticket's file name
without `.md`), each Slice's review by a fresh reviewer, and the merge request by `deliver`.

At each move the outgoing agent is ended and must be Quiet before the next one starts; one
that will not stop parks the Run on `predecessor-not-quiet` until it has. The new agent's
first message is the host's trimmed Hand-over: the ticket, one line per accepted Slice, the
Checks, the branch and head, and the Task notes. A wait, a repair, an answer or a restart
stays with the agent doing the work.
On the board each builder is a tab, the live one marked, and Go to pane opens it.

### Collie's tools per role

The shared **Collie tools per role** setting, `role_tools`, is `all` until you change it:
every agent Collie launches is offered all of Collie's tools. Under `role`, an agent is
offered only the tools its role uses:

| Role                             | Collie tools                                                   |
| -------------------------------- | -------------------------------------------------------------- |
| `implementer` (builds and fixes) | `collie_run`, `collie_artefacts`, `collie_report`, `collie_do` |
| `reviewer`                       | `collie_run`, `collie_artefacts`, `collie_report`              |
| `healer`                         | `collie_do`, `collie_artefacts`, `collie_report`, `collie_run` |
| any other role                   | every tool, as under `all`                                     |

`collie_do` is offered whole: none of its actions is taken from a role that has it. The Home
chat keeps every tool under both values. On Claude Code, Codex and OpenCode the role
reaches Collie's tool server in the entry Collie gives the harness, and the server lists
and accepts only that role's tools: a call to one it left out is refused with the tool and
the role named. Pi has no Collie tool server, so its extension lists only the role's tools
and one left out is simply absent. No harness flag is added, so your own MCP servers,
plugins and skills, and your `agent_profile`, reach the agent exactly as under `all`.

A tool left out is still reached on the command line, `collie tools call <tool>`, through
the same checks. Each agent's start line in its Run's `agents.log` says what the setting did: the
role and how many tools it has, or every tool for a role without a list. It takes effect
for agents started after the change.

```sh
collie settings set role_tools role
```

### Claude subagents

The shared **Claude subagents** setting accepts JSON for Claude agents launched by a Run.
An empty setting preserves native behavior. It does not change other Harnesses, Home chat,
Desktop chat, or your ordinary Claude sessions. Set it through either Settings view or the CLI:

```sh
collie settings set claude_subagents '{"model":"sonnet","maxDepth":1,"maxConcurrent":2,"cacheTtl":"1h"}'
```

This example sets a Sonnet fallback, prevents nested delegation, and limits ordinary Agent
spawns to two concurrent workers. One-hour retention is an explicit choice for workers
that resume after pauses. No values in this example are shipped defaults.

| Field           | Values                        | Behavior                                                                                                        |
| --------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `enabled`       | Boolean                       | `false` denies Claude's `Agent` tool. `true` adds no Collie denial and preserves native restrictions.           |
| `model`         | Claude alias or full model ID | Sets the default subagent model. `default` uses Collie's pinned Claude default.                                 |
| `forceModel`    | Boolean                       | `true` requires a model and requests Claude's force override. `false` explicitly disables that override.        |
| `cacheTtl`      | `5m` or `1h`                  | Sets retention for Claude's subagent/background-request bucket. Leaves the main conversation's retention alone. |
| `maxDepth`      | Positive whole number         | Maximum subagent layers below the managed agent. `1` prevents nested delegation.                                |
| `maxConcurrent` | Positive whole number         | Limits ordinary concurrent Agent spawns within each managed agent.                                              |

Every omitted field keeps its inherited or native value. Workflow, role, scope, and call
preferences can override individual fields; see the [SDK guide](sdk.md#claude-subagent-policy).
The choice is recorded before launch and survives recovery. Changed defaults affect new
work; they do not reconfigure a live conversation.

Without `forceModel`, invocation and agent-definition model choices take precedence over
the fallback, including the built-in Explore and Plan agents. Forcing a model overrides
specialist choices, but Claude's forks and skills using inherited models have exceptions.
Check the running worker's model with `/tasks`. See
[Claude's model precedence](https://code.claude.com/docs/en/sub-agents#choose-a-model).

An ordinary subagent warms its own cache. Longer retention cannot transfer the parent's
cache or increase context-window capacity. One-hour cache writes cost more than five-minute
writes, so short workers can become more expensive. Native environment overrides and
provider restrictions still apply; see
[Claude's cache controls](https://code.claude.com/docs/en/prompt-caching#cache-lifetime).

Concurrency is a native scheduling limit, not a spending quota. Resumes and `/subtask` can
exceed it; ultracode, native workflow agents, and teammates have separate behavior. See
[Claude's concurrent subagent limit](https://code.claude.com/docs/en/sub-agents#concurrent-subagent-limit).

Keep delegation available for substantial research and verbose output. Audit skills that
require background agents before disabling it. Denying Claude's Agent tool leaves
Collie's own agents, panels, reviews, and child Runs available.

Collie merges policy into the managed agent's additional settings, preserving hooks,
profile overlays, and native settings sources. It also applies with compaction disabled.
A configured unsupported control parks the launch before opening a pane and names the
required Claude version: 2.1.63 for delegation, 2.1.217 for limits, 2.1.242 for retention,
2.1.251 for fallback model precedence, and 2.1.257 for the force override.

### What a Claude agent's auto mode is told

Claude Code's auto mode judges each action an agent takes. So that it knows which session
it is judging, every Claude agent's `--settings` file carries an `autoMode` block for its
Run ([ADR-draft-what-a-run-authorises-reaches-auto-mode](adr/draft-what-a-run-authorises-reaches-auto-mode.md),
D3). Collie writes it at each launch, after merging the `agent_profile` overlay, from facts
the launching Run holds. Every list starts with `"$defaults"`, so Claude Code's defaults
and your own lists still apply. Collie never writes `soft_deny` or `hard_deny`, and
`agent_profile` cannot set `autoMode` or `permissions`. Codex, Pi and OpenCode get no block.

`environment` says:

1. **This session**: the agent, its Run, Workflow and Machine, started by your Collie.
2. **Checkout**: its directory, `origin`'s URL, and its branch, which is one of:
   "which this Run's Task created"; "which this Run's Task created, and which the forge
   reports protected or could not say"; "which this Run was given and did not create"; or
   "detached at the default branch" for a roaming checkout.
3. **Collie**: the `collie` CLI, the `collie_*` MCP tools and the state directory are your
   own installation acting on your own Runs, not a shared resource.
4. **collie-delivery messages**: what a [Delivery](../CONTEXT.md)'s sender line means, and
   that a step's own message and its `Cleared for this step:` line are your request.
5. **Your request**, only where you started the Run on the board, in Desktop, in a
   terminal, or through chat: `The user started this Run <door> with: "<words>"`. The words
   are the start's input as given or, through chat, your own message that turn, never
   chat's input. Credentials are removed, and words over 2,000 characters are cut, saying
   so. A Run an agent, a Schedule or a script started has no request entry.

`allow` adds:

- **History on the Run's Task's branch**: `git commit --amend`, a rebase of that branch,
  and publishing the rewritten head with `collie run publish <run> --force-with-lease`,
  which the host pushes with a lease at the head the Task last published there. That
  publish is the only way rewritten history reaches `origin`: the allowance never names a
  raw `git push --force-with-lease`, nor any other branch. Only where a Run of the same
  Task, this one included, created the branch, the agent works in a checkout of the same
  clone (any worktree of it, even once the creating Run's checkout is removed), and the
  forge says, when the agent is launched, that it is unprotected.
- **Your stated intent**: an action your starting words name directly and specifically, on
  this Run's repository. Only where entry 5 is there.

**"The Run's Task created the branch"** is recorded when a Run's checkout is placed: the
branch was neither a local branch nor on `origin` before. A follow-up Run placed on that
branch has every record its Task holds for a branch of that name, and its launch takes the
one on its own checkout's origin and clone. A checkout that already existed, a branch given outside the
Task, such as another person's merge request under review, a roaming checkout, and a Run
recorded before this was kept never created one.

**"Unprotected"** is read from the forge at each Claude launch, since a branch the Run
created can match a rule already (a new `release/*` branch, say). The branch is protected
where it is the default branch, or matches any protection rule or ruleset, whatever the
rule allows: on GitLab, the project's protected branches, wildcards included; on GitHub,
the rules active for the name, which apply before it is pushed, and the classic protection
rules' patterns. A forge that cannot be read counts as protected. A rule added after an
agent was launched is not in its block, and the forge itself still refuses the push.

Site policy stays yours, in your own `~/.claude/settings.json`, which your own sessions
need too: which repositories are public, which environments are stage, which team services
are shared. To see what an agent is judged by, run this yourself:

```bash
claude --settings ~/.local/state/herdr/plugins/cego.collie/agents/<run>/<step>.settings.json auto-mode config
```

Use the file the agent's launch passed, which is its control directory's `settings.json`
when Collie's compaction controls are on. It should list the Run's entries beside every
default `soft_deny` and `hard_deny`. An agent that runs it is refused as `[Auto-Mode Bypass]`,
so this check is yours.

## Compaction between pieces of work

Collie reuses an agent across a Workflow's operations and a fix round's iterations, so
its context grows all day. A reused agent is given its next piece of work only once core
reports it idle: while it is working or blocked, nothing is sent, and the Run log says
`<agent>: still working; <step> waits for its turn to end`. Then Collie reads that
harness's own current-context measure and, at or above `compact_at_tokens`, asks it to
compact natively and waits for the outcome before sending anything.

One absolute number rather than a percentage: the four harnesses measure different
windows, and one number is what you can reason about. **150,000 tokens** by default, so an
agent working through a plan's tickets starts each one well short of its window.
`"compact_at_tokens": 0` turns the feature off; anything else has to be a whole number of
tokens above zero, and a value that is not is refused where it is written and fails a step
that would launch an agent rather than falling back to the default. There are no workflow,
step or per-harness overrides, and the five-minute wait below is fixed.

This is the harnesses' own compaction, asked for through their own official interfaces,
and their automatic compaction is left switched on. A harness that compacts before
Collie's threshold has already done the job; Collie's threshold is an extra floor, not a
replacement.

So two compactions are at work, and they are set apart:

- `compact_at_tokens` is Collie's floor, checked only at a work boundary, before a reused
  agent is given its next piece of work.
- Claude Code's and OpenCode's own compaction happens whenever a conversation fills its
  auto-compact window, which is `claude_auto_compact_window` ("Claude Code's auto-compact
  window" under Settings). Collie starts every Claude Code agent of a Run, and the Home's
  native chat on Claude Code, with it as `--autocompact <value>`: 300000 until set, or
  `auto` for the model's own tuned window, which on a 1M model is about 967K. For OpenCode
  agents (and Managers), Collie's server plugin caps model context limits above the
  configured window (leaving smaller models and `auto` untouched), so OpenCode compacts at
  the configured level instead of waiting for a 1M model's full window. The setting is for
  that launch alone, outranks your `~/.claude/settings.json` and managed settings, and
  writes nothing to `~/.claude`. It is
  read at each start, so an edit reaches the next agent without restarting the host; an
  agent already running keeps the window it was started with.

A `CLAUDE_CODE_AUTO_COMPACT_WINDOW` exported on a Machine still overrides the setting, so
look there first if an agent ignores it. Whether the installed `claude` takes
`--autocompact` is read from its `--help`; one that does not is started without it and the
Run's log, or the chat's, says so. A value in `config.json` Claude Code would not take —
hand-edited to `50000`, say — stops that launch, naming the setting and the value (the
native chat is then unavailable, the board unaffected), rather than being
replaced by 300000. A window below `compact_at_tokens` only means Claude compacts first,
which is fine.

If a harness is too old for Collie's compaction controls, or its version cannot be
checked, the Run still starts without those controls and logs the reason. Native
compaction stays enabled. Optional telemetry support is not a prerequisite for doing work.

What a launch installs, per harness, into that agent's own control directory — never
into your `~/.pi` or `~/.claude`:

| Harness     | Verified against | What it installs, and what reads the context                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pi          | 0.87.1           | An extension passed with `-e`. `ctx.getContextUsage()` is the estimate Pi's own compaction and footer use, and `ctx.compact`'s per-request callbacks are the outcome.                                                                                                                                                                                                                                                                             |
| Claude Code | 2.1.263          | A settings file passed with `--settings`, which is _additional_ settings. Its status line reports `context_window` — input plus output, cache folded into the input total exactly once — and its `PreCompact`/`PostCompact` hooks are the lifecycle — the request's token reaches `PreCompact` only, so the completion is the one that follows it.                                                                                                |
| Codex       | 0.162.0          | An App Server of its own on a loopback port, with the ordinary TUI pointed at it by `--remote`. The agent's Collie MCP server is given to the App Server as well as the TUI: the server runs the agent's tools, and the TUI waits for every MCP server it is given. `thread/tokenUsage/updated`'s `last.totalTokens` is the context its own indicator shows, `thread/compact/start` is the request, and the compaction's own turn is the outcome. |
| OpenCode    | 1.18.9+          | The ordinary TUI hosting its own loopback server, on a session Collie created for it. The latest assistant message's tokens are the accounting OpenCode's own overflow predicate reads, `POST /session/{id}/summarize` is the request, and the compaction's own message is the outcome.                                                                                                                                                           |

Two things to know about the Claude one. It borrows your status line, so it prints the
context percentage there and Claude stops showing most of its own footer hints; if that
is not a trade you want, `"compact_at_tokens": 0`. And Claude has no documented
compact-failed hook, so a compaction of its that fails is an unresolved outcome — the
last rows of the table above — rather than a confirmed failure. Collie will not call a
missing `PostCompact` a failure until it has read Claude's transcript, ten minutes after
it asked.

Claude's compaction also has no request id of its own, so Collie puts a token in
`/compact`'s instructions and reads it back out of `PreCompact`, which is the only hook
that carries them — a `PostCompact` payload is its trigger and the summary it produced.
So a compaction of Collie's own is known by its start, and what completes it is the first
manual completion that follows on the same session, the way Codex's and OpenCode's are
told by what was not there before. An automatic compaction of Claude's is a different
trigger, and your own `/compact` in the pane starts with a `PreCompact` of yours, which
leaves Collie's attempt unresolved rather than letting it take your completion.

Codex is one server per agent, and that is load-bearing rather than tidy. On a shared
server `thread/loaded/list` answers with every agent's thread and nothing in the protocol
says which is whose, so an endpoint that has two threads on it is refused rather than
guessed at. `thread/compact/start` carries no request id either, so Collie records which
compactions the thread already had before it asked, and only one that was not there
before can be its own. That compaction runs as a turn, so the turn's status —
`completed`, or `failed`/`interrupted` — is Codex's own answer rather than an inference
from an idle pane.

Each Codex agent's server is detached, so it outlives the Run that launched the agent and
is still there for a hand-off. The next launch puts down the endpoint of any agent core
no longer has, which is also what stops the control directories accumulating.

Collie's managed Codex agents run all enabled hooks without a startup review. Where the
installed Codex lists `--dangerously-bypass-hook-trust` in its help, Collie passes it to
the remote TUI, which forwards hook approval to its App Server session. This applies to
initial launches, fallbacks and replacement agents after a resume; a reused agent and
its compactions keep that session's approval. New or changed hooks need no saved trust
hash. Disabled hooks stay disabled, tool permissions keep their configured mode, and
Collie does not rewrite the user's Codex config. Older Codex versions receive no new flag.
See Codex's [hook trust documentation](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks).

OpenCode needed the opposite trick. Its servers do not isolate sessions at all — every
one answers with every session in the project, and its "which sessions are active"
endpoints are empty unless a session is mid-turn — so nothing in the API could tell two
agents in one directory apart. So Collie creates the session itself at launch, on a
server that lives just long enough to make it, and hands it to the agent with
`--session`. Identity is then Collie's own rather than something to infer. A 200 from
summarize is the handler's own `true` after its loop and says nothing about what the loop
did, so success is the compaction's own message appearing; that message's error state —
including a context too large to compact — is the confirmed failure. And a sample taken
before a compaction is dropped rather than reused: the agent's last real message then
describes a context that no longer exists.

What happens at a boundary:

| What Collie finds                                                                | What it does                                                                       |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `compact_at_tokens` is `0`                                                       | Sends the work.                                                                    |
| A freshly launched agent's first work                                            | Sends it. There is nothing behind it to compact.                                   |
| A usable sample under the threshold                                              | Sends the work.                                                                    |
| A usable sample at or above it                                                   | Asks the harness to compact, then sends the work once it completes.                |
| No usable sample — the harness has not measured this context, or the read failed | Warns, sends the work, and asks for no compaction from a guess.                    |
| The harness confirms the compaction failed                                       | Warns and sends the work anyway.                                                   |
| Five minutes with neither a completion nor a failure                             | Keeps waiting, shows the Run needs you, and sends the work by itself once it does. |
| Ten minutes, on Claude or Pi, with neither                                       | Reads the harness's transcript: a compaction since the ask is done, none failed.   |

The last row is the one to know about. An acknowledgement, an idle pane, an unrelated
compaction and a dropped connection all establish nothing, so Collie will not call the
attempt over — and a timeout is not proof that the agent stopped compacting either.
So it does not retry, does not touch the agent, and does not replay the work. It keeps
waiting, and the board says the Run needs you: `<agent>: compaction <id> has not finished
after 5 minutes; Collie keeps waiting and sends <step> once it does. Check its pane.` The
Run is not parked. When the harness reports the completion or the failure, the note goes
and the work is sent, with no resume. A steer still reaches the agent while it waits, and
a stop ends the wait with nothing sent. Nothing will send that agent work while the attempt
is still in the air, `collie run resume` included.

Claude and Pi say a compaction finished through a hook or an extension writing to the
agent's control directory, and that record can be lost: a full disk, a hook that never
fired. So ten minutes after Collie asked, an attempt still unresolved on either is settled
against the harness's own transcript, the one its status line or extension last named. A
compaction entry stamped since the ask (Claude's `compact_boundary`, Pi's `compaction`)
resolves it as done; none, or no transcript to read, resolves it as failed, which warns
and sends the work. Codex and OpenCode are asked their own server already, so they are
never reconciled.

So look at the pane, and decide. If the compaction did finish and the harness simply
never said so, the attempt is released by deleting that agent's control
directory, `<state>/compaction/<agent>/`, where `<state>` is
`COLLIE_STATE_DIR`, or `~/.local/state/herdr/plugins/cego.collie` when unset. Collie reads a missing record as an agent it
does not manage, so the next boundary measures the agent again from scratch. Killing the
agent works too: whatever replaces it is a new agent with controls of its own.

Only newly launched agents are managed. An agent that was already running before you
turned this on keeps working exactly as it did — there is no migration, retrofit or
restart flow, and there is not going to be one.

Why each harness is wired the way it is, and which of the plan's assumptions the
installed releases turned out not to support:
[ADR-0007](adr/0007-compact-a-reused-agent-at-a-work-boundary.md).

## Trust: the first run in a repo

Starting a Run selects its directory; Collie does not ask you to approve that selection
again. Before an agent's harness starts, Collie checks whether that harness trusts the
directory the agent will work in, once per directory and harness in a Run. If it does not,
Collie writes `hasTrustDialogAccepted` for that directory into `~/.claude.json`,
which is where claude keeps the answer to its own dialog. The same write accepts Code
Mode's caveats (`codeModeCaveatsAcceptedV1`, `codeModeAutoModeCaveatAcceptedV1`), so a Claude
agent started in Code Mode does not stop at that question either. The previous file is copied to
`claude.json.bak` in the Collie state dir first, every other project and setting is carried
over as it was, and the new file is renamed into place with the old one's permissions, so
no reader ever sees it half-written. It is still a read-modify-write of a file claude owns:
if a claude session saves in the same instant, that save is the one that loses. It happens
once per directory, so the window is opened once.

A grant, or the reason nothing was granted, is a `trust claude:` line in the Run's
`agents.log`. A `~/.claude.json` Collie cannot read is left alone, and a grant that fails never stops the launch: claude asks in
its own pane instead.

`trust` defaults to `auto`. `never` leaves trust to Claude's own dialog. The old `ask`
setting is accepted as `auto`; Collie's duplicate trust menu has been removed.

If you do let claude ask, nothing breaks: `agent start` reports the agent blocked, which is
not a failure, so the run says which pane wants you and waits. It cannot answer
for you — the dialog shuffles its options between runs, so there is no safe key to send.

## Permissions: auto by default

Most harnesses ask before running a tool call they have no rule for, and they ask in the
agent's own pane — the one place a Run nobody is watching cannot answer. So agents start in
their harness's auto mode, where the harness reviews each call itself instead of asking,
and `permissions` in `config.json` says so. (pi has no tool-approval prompt, so every value
starts it the same way; opencode has no auto mode, so `auto` starts it as `harness` does.)

| Value     | What a Run does                                                                              |
| --------- | -------------------------------------------------------------------------------------------- |
| `auto`    | Default. Each agent is started in its harness's auto mode, where it has one.                 |
| `bypass`  | Opt-in. Each agent is started with its harness's switch past every prompt, where it has one. |
| `harness` | No switch. The harness's own settings decide, and a prompt waits in the agent's pane.        |

Where Claude Code's managed settings — your organisation's, which no flag gets past —
disable bypass mode (`permissions.disableBypassPermissionsMode` in
`/etc/claude-code/managed-settings.json` or a file in `managed-settings.d/` beside it,
`/Library/Application Support/ClaudeCode/` on macOS), a claude agent asked for `bypass` is
started in auto mode instead, and the run's `agents.log` says so.

Know what `auto` buys: the agents run commands, edit files and install things with nobody
asking you, inside the checkout the Run is working in, and the harness's review is the
only check on them. `bypass` takes that check away too. `implement` and
`renovate` and `investigate` are the workflows Collie gives a checkout of their own, so their agents work in
a worktree rather than in yours, and what `implement` does is reviewed before it becomes a
merge request. Every other workflow — `plan`, `review`, a standalone `architecture` — runs its agents **in the
checkout you started them from**, with your uncommitted work in it and neither of those
fences in the way. That is the case to weigh before leaving the default on, and more so before choosing `bypass`.

Set `permissions: harness` in Settings if you would rather answer the prompts yourself, or
`permissions: harness` on a single operation (see
[authoring](authoring.md#harnesses-models-and-effort)) for one that should ask.

An unknown value is refused by Settings. One hand-edited into `config.json` still opens in
Settings, where you would put it right, and starts agents in `auto` until you do.

Trust is unaffected and still answered first: it decides whether the harness will work in
the directory at all, and permissions only decide what it asks about once it does.

## Schedules

A **Schedule** is a start your Machine's host makes by itself, whenever a cron expression
falls due ([ADR-0052](adr/0052-a-schedule-is-a-saved-start-its-host-fires.md)). It is saved
with what an agent's start names — the Workflow, every Input, the checkout — and checked
when it is added, so one that could never start is refused then rather than at seven the
next morning:

```sh
collie schedule add nightly-review --cron "0 7 * * *" review \
  --input target=branch:main --input plan= --input proves= --workspace ~/src/app
collie schedule list
collie schedule pause nightly-review
collie schedule resume nightly-review
collie schedule remove nightly-review
```

The cron expression is read in your Machine's time zone unless `--tz` names another, so
`0 7 * * *` is your seven o'clock across a change of daylight saving time. The Schedule
keeps the checkout's path for when it fires.

Each occurrence starts an ordinary Run, placed as a fresh start is — its own Task,
unless it is about a Task's work: a merge request one of its Runs opened or
was given, or a branch a Task's Runs were placed on — and recorded as started by the
Schedule. A Schedule fires only on the Machine it was added on, and only while that
Machine's host runs: the host is a process a client starts, not a service, so a Machine
that is off or whose host nothing has started fires nothing. When the host is next up, the
occurrences it missed start once, late, for the latest of them. A Schedule runs one Run at a
time: an occurrence that falls while its last Run is still going, asking, parked or stalled
waits, and starts as soon as that Run ends, so a stuck Run becomes one card to look at
rather than a pile of them. While core does not answer, the start waits and tries again
each minute; any other refusal is recorded against that occurrence, and the next one is
tried as usual.

Pausing stops it firing and leaves any Run it started going. Resuming fires it from its
next occurrence, with no catch-up. Removing it keeps every Run it started. `collie schedule
list` shows each Schedule's Workflow, checkout, cron expression and time zone, its next
occurrence, whether it is paused, and what became of its last occurrence: its Run and that
Run's status, that it is waiting for core, or why it was refused. Every change and every
occurrence is recorded with who asked in `schedules/<name>/operations.jsonl` under the state
directory.

You can ask chat to manage Schedules: “Schedule a review of `/src/app` on `vm` every morning
at seven,” “Pause `vm:nightly-review`,” or “Remove `vm:nightly-review`.” Chat carries out
your request at once through the same host operations as the CLI, and reports any refusal.
Adding one requires every Input, just as starting a Workflow does.

The Flock chat reads each Machine's Schedules with `collie_schedules` and names them
`<machine>:<name>`. Your **Machine rule** covers Schedules as well as starts, unless your
message names a Machine. With several Machines reachable, an add that names none is
refused. An unreachable Machine is reported; chat never schedules the work somewhere else.
Native chat reads and manages its own Machine's Schedules and says which Machine it acted on;
for another Machine it runs `collie --machine <machine> schedule`.

In Desktop, the Machines page has a **Schedules on <machine>** section for each Machine,
with the same facts as `collie schedule list` and the cron in words ("every day at 07:00",
"every Monday and Friday at 06:30", "on day 1 of each month at 07:00") with the expression
beside it; a cron with no such reading shows its expression alone. Each row can be paused,
resumed, removed, or moved with **Move to…**. A Machine Desktop cannot reach says so: its
Schedules still fire there while its host runs. One whose Collie is too old to list them asks
for an upgrade.

**New Schedule** opens filled in from the Schedule that ran last (Workflow, its Inputs and
checks, directory, Machine, time and time zone) and says it in one line, such as "Start
self-improve on vm every day at 07:00, in /src/collie.", with when it fires next and, in a
quieter line, which Schedule it copied; **Create Schedule** adds it as it reads. **Change…** opens the Workflow, Machine, directory, how it repeats (Daily, Weekdays,
Weekly or a Cron of your own) and when. There is no one-off: a Schedule is a cron. Its name is
the Workflow's, numbered where that Machine already has one by that name. A Workflow changed
there starts with no Inputs, so one that requires Inputs is refused by its host, which the form
says. With no Schedule to copy it starts on this computer from the latest Task on its board,
with that Task's Workflow and checkout, and says so; where that Workflow needs Inputs, it takes
the first Workflow there that needs none. With no such Task it starts in this computer's
Projects root, with the first Workflow there that needs no Inputs. Choosing another Machine takes that Machine's first such
Workflow instead and says no next time, since its clock is not known here. A Machine with no Schedules offers **New Schedule on
<machine>**, the same form on that Machine.

**Moving** a Schedule takes three steps over the two Machines' hosts: it is added on the
other Machine, paused, with the same start; removed from this one; then resumed there. It
starts fresh there, with no catch-up, and the Runs it already started stay where they ran.
Name its checkout on the other Machine where the path differs. Both Machines must be
reachable, or nothing is moved (`machine_unreachable`). A move that stops after the first
step leaves the new copy paused and says so, and the same move asked again finishes it
without doing any step twice. Desktop's **Move to…** and the Flock chat's
`collie_move_schedule` run this one sequence.

From a terminal, `--machine` puts a Schedule on another paired Machine, and pauses,
resumes or removes one there:

```sh
collie --machine vm schedule add nightly-review --cron "0 7 * * *" review \
  --input target=branch:main --input plan= --input proves= --workspace /home/me/src/app
collie schedule list
collie schedule move nightly-review --to laptop --workspace /Users/me/src/app
```

That Machine decides the add: its own saved Workflows and its own checkout, so name the
checkout by its absolute path there. `collie schedule list` lists every Machine's Schedules,
and names a Machine that did not answer. `collie schedule move` moves one from this Machine,
or the one `--machine` names, to `--to`, as Desktop's **Move to…** does.

A Run a Schedule started says so on its record: "Started by schedule `nightly-review` for
2026-10-14T05:00:00.000Z".

## Self-improve

`self-improve` is a shipped Workflow for any project: it files, and starts to fix, what a
day of Runs shows is wrong with the project it runs in
([ADR-0053](adr/0053-collie-files-and-fixes-what-its-own-runs-show.md)):

```sh
collie run start self-improve --input runs=checkout --input improvements=2
```

`runs` is required and nothing infers it. `checkout` reads the Runs whose project is the
checkout it runs in; `machine` reads every Run its Machine admitted, and alone files
`defect`s, Collie misbehaving. It reads the 24 hours before it started, leaving out its
own children; an earlier `self-improve` Run and its Improvements are read like any other.
A day with none starts no agent and only restarts an earlier failed start (below). Otherwise one `retrospective` agent reads
those Runs' records with the installed `retro` skill and reports what they show is wrong,
at most ten findings, most severe first. A finding seen in only one Run is left out unless
it is a `defect` or matches an open issue; with `runs=checkout`, one about Collie itself is
left out as "about Collie". Each finding that is left gets one "seen again" comment on the
open issue it matches, or the open issue carrying its key, or is filed as a new issue on
the forge of the checkout it runs in. Up to `improvements` groups of newly filed issues
then start there as Improvements, each a `plan` of its own card that builds itself
(`then=implement`) and ends at a reviewed merge request that closes its issues. Its goal
is those issues as the forge holds them, read back by number, because the forge's open
listing can lag issues filed seconds before. Nobody is asked anything, and nothing is
merged. `improvements=0` files without building.

It works in a worktree of its own, cut from the checkout it was started in and detached at
`origin`'s default branch as just fetched, so a shared, dirty or stale checkout is neither
touched nor read. The triage, the filing and the Improvements' `plan` Runs work there; the
Runs it reads are still that checkout's. A Run of that repository that has not ended and
holds one of its roaming checkouts, such as a `renovate`, refuses the start; one an ended
Run kept work in is [passed over](#a-run-that-roams-across-branches). The [cleanup](#cleanup) sweep removes
the worktree once the Run has ended, however it ended, and nothing works in it any longer.
An `origin` that will not fetch refuses the start, so it never triages stale code.
Collie's own code, though, is judged against the release the Machine's host runs, which the
triage is told: a Collie fix counts as already fixed only where its commit is in that
release's tag.

Before it files or comments, it also matches each finding against work already done or
under way, and leaves it out, with why, where:

- its key marker is on an issue closed since the checkout's last release tag (the newest
  tag by creator date): "fixed on master since <tag>, not yet released". Nothing is
  commented there, even where the window's Runs still show it: they ran a release that
  cannot hold the fix;
- an active Run on this host, one admitted in the last seven days and not ended, names its
  key as a word or its issue as `#n` in its goal or its plan: "being fixed by <run>";
- an open merge request's description carries its key marker: "being fixed by <url>".

Where its key is on an issue whose fix a release has since carried, inside the window, it
is commented on that closed issue with the finding's Runs either side of that release, out
of the window's Runs either side: `<key>: 4/10 Runs before <tag>, 1/10 after`. The same
line is under "Released fixes" in `summary.md`. A finding with no released fix records no
such figures.

Its cost in `collie run metrics` is its own tokens plus every child Run's, its
Improvements and the Runs they started, each listed ([Metrics](cli.md#metrics)).

It measures the questions its window's Runs asked, computed from the report rather than
judged by the agent: how many were asked per merge request that landed in the window, and
how many implement Runs reached a merge request without failing, of those that reached one
or ended. A class of question — one workflow's question by its name, however many times a
Run numbers it — answered the same at least nine times in ten over at least ten answers is
a `defect` finding, `repeated-answer-<workflow>-<question>`: Collie asks what it already
knows. Like any `defect`, it is filed only with `runs=machine`.

A Run resumed after an upgrade keeps the window it already recorded. If that window
predates question measures, its summary says they were not recorded, and it generates
no repeated-answer findings. It does not read a new window or repeat completed triage,
issue filing or Improvement starts.

It waits for its Improvements, then writes `summary.md` in its Run directory: those two
question measures; each issue filed or commented, by category; each Improvement's Run and how it ended; each released
fix's before and after; and each finding left out, with why. An Improvement that fails is listed there, and the Run still succeeds.
Beside it, `improvements.json` keeps each Improvement's name, issues and how it ended.
When the forge cannot be read, the retrospective still runs and `summary.md` keeps the
question measures, its findings, evidence and proposed improvements, with the reason nothing was filed. No issue,
comment or Improvement is started on that path.

An Improvement that failed to start, because its issues could not be read back, is started
again by the next `self-improve` Run of the same project, the next day, from an earlier
Run's `improvements.json` of the last seven days. That happens only while every issue it
fixes is still open, and while no Run of the project started since names one of them in a
`Closes #n`, so work a person or another Run already began is not duplicated. Restarts take
`improvements` slots before the day's new Improvements, and are listed in the summary like
them; a day with no Runs to read still starts them. One that started and then failed is not restarted: it is its own card, waiting on a
person.

Run it daily with a Schedule. For a project:

```sh
collie schedule add project-daily --cron "0 7 * * *" self-improve \
  --input runs=checkout --input improvements=2 --workspace <its checkout>
```

Collie improves itself the same way, with `runs=machine` in a Collie checkout, one
Schedule per Machine whose Runs should be read, since a Run reads only its own Machine's:
Collie's bugs seen in any project's Runs are filed on Collie's tracker.

```sh
collie schedule add collie-daily --cron "0 7 * * *" self-improve \
  --input runs=machine --input improvements=2 --workspace <Collie checkout>
```

**The `retro` skill** is Matt Pocock's, installed like every skill: `prepare.sh` and every
`collie upgrade` put `mattpocock/skills` in `~/.agents/skills`, and it floats with them
([ADR-0005](adr/0005-skills-float-and-are-not-pinned.md)). The `retrospective` Persona names
it, and `retro` reads `writing-for-agents` itself. A Machine without it fails the Run,
naming the repair, before any agent starts and before anything is filed. The Workflow's
Markdown adapts `retro` to the day's Runs, and wins where the two differ.

## Tune-up

`tune-up` makes a repository measurably faster, and keeps nothing it cannot prove
([`docs/workflows.md`](workflows.md#tune-up) has its inputs and steps):

```sh
collie run start tune-up --input focus="search" --input cycles=5
```

Start it in the checkout you want tuned. From Home, a repository URL or path places it in
the local checkout that names it; a tune-up never clones, and from the CLI a `repository`
naming another checkout is refused at the start. `cycles` must be a whole number from 1 to
20, and defaults to 5.

It reads the project and its telemetry, commits a benchmark harness, and has the host
measure the base against itself to learn how noisy this Machine is. On a shared, busy
Machine a wall-clock metric can come back `inconclusive` there: have the harness declare a
counter (instructions, allocations, queries, bytes) for it, and the Run switches to the
counter instead of ending.

Then it spends its Cycles: each tries one change, kept only where your checks pass and the
host measures a gain with no guardrail giving way, and reverted to the exact tree it started
on otherwise. A reverted Cycle counts. `wall_time` (such as `--input wall_time="2 hours"`)
stops new Cycles once that much time has passed since the Run started, but never stops one
halfway. Its findings are in `handoffs/tune-up-findings.md` in its Run directory, rewritten
after each Cycle, every statement marked measured, telemetry or hypothesis, with the
research under the opportunity it changed.

What it kept is measured once more against the merge base its merge request targets, after
merging a moved default branch, and reviewed for correctness and for whether the benchmark
measures what it claims. Only a gain that survives both reaches a merge request, whose
description Collie writes from the Measurements, with every sample and the commands to
reproduce it collapsed at the end. A gain that does not survive is dropped, and the Run
ends with its findings and no merge request.

A tune-up never puts load on production, which it only reads with bounded queries, never
auto-merges or deploys, and never changes another repository. One Measurement runs on a
Machine at a time, and waits while the Machine is [Short of memory](#short-of-memory).

## Cleanup

Collie removes what it made once nothing needs it, and only what it can show it made
([ADR-0045](adr/0045-collie-removes-what-it-made-once-nothing-needs-it.md)). The host sweeps
every ten minutes, whether or not a pane is open. A sweep removes:

- **A Task's checkouts** wait until an hour after the Task is **Finished**, seen or not.
  No external workspace is created or closed. A Task that stops being Finished, because a
  new Run joined it or a steer reopened it, waits again.

- **Worktrees** Collie made, once they are **Settled** (see
  [What a run does to your repository](#what-a-run-does-to-your-repository)).
- **Build caches** in a worktree Collie made, such as a Cargo `target`, once no Run that has
  not ended works in that worktree, even while the worktree itself is kept. A build cache
  is a directory git ignores that holds a `CACHEDIR.TAG`. Nothing else in the worktree is
  touched ([ADR-draft-a-worktrees-build-cache-goes-once-no-live-run-works-in-it](adr/draft-a-worktrees-build-cache-goes-once-no-live-run-works-in-it.md)).
- **Staged module generations** under `~/.cache/collie/entries`, once unused for 7 days.
  Loading a module again counts as using it, and one that is needed after it went is
  staged again.
- **State no Run owns:** a Run's directories under `runs/`, `agents/` and `evidence/`, its
  `stop.`, `hold.`, `parked.`, `awaiting.` and `notified.` markers and the steering ledgers of its
  agents, once no Run has a row for them and nothing in them has changed for a day. That
  includes what the previous engine left, and `events.*.log`, `plans/` and `runs/.seq`,
  which nothing reads.
- **CLI receipts** under `requests/`, 30 days after they were written.
- **Uploads** under `uploads/`, a week after a front door last asked for them; a Run given
  one holds its own copy.
- **Compaction controls** of an agent core no longer lists, with the endpoint it
  held open. A Codex agent's server is stopped first; if it does not reach **Quiet** the
  record is kept, and listed with the reason ("its Codex turn has not stopped: …"), until a
  later sweep finds it stopped. A launch puts down such records the same way, and never
  fails over one it keeps.
- **Runner copies**, but the running version's and the newest: the versions `collie upgrade`
  downloaded into the state directory's `runners/`, and the runner Desktop's onboarding put
  under `~/.cache/collie/runners`.
- **Desktop's own files**, on a computer with Desktop: staged updates, runner copies, usage
  lines, chat attachments unused for 30 days and transfers abandoned for a day, which
  Desktop also removes itself as it starts (see [Collie Desktop](#collie-desktop)).
- **Renovate clones** under the state directory's `renovate-repositories/`, once no Run uses
  one and no checkout of it is left.
- **Measurement base trees** under the state directory's `measurements/trees/`, each with
  git's record of it, once its Run has ended or has no row
  ([`collie measure`](cli.md#measure)).
- **Git checkouts in a settled Run's directory**: every clone or worktree an agent made
  under it, once the Run has ended and core lists none of its agents. A worktree is removed
  through git, even a locked one, so its repository forgets it. A clone, or a checkout
  whose git directory lives elsewhere, is kept while any worktree of it is still on disk:
  one outside the Run, or one inside it that the sweep keeps. A checkout nested in another goes first, and one kept keeps every checkout
  around it. The Run's log, handoffs and other records stay.
- **Check processes** no host is collecting, proved by their record or by the marker they run
  with: ended with SIGTERM, then SIGKILL if that leaves them running. A check the host is
  collecting is kept, and `collie doctor` warns while one is left.
- **Agent processes** an agent left running outside its pane — a `setsid` or `nohup` child,
  a host it started and everything under that host — once the agent's Run is over or the
  agent was closed: ended with SIGTERM, then SIGKILL. A live agent's processes, its open
  pane's own, and those of a Run this host does not know are kept
  ([internals](internals.md#agent-leftovers)).
- **Tasks**, a year after they were archived, with every one of their Runs, once nothing
  — an agent, a checkout, another Run — needs them. A Task still on the board is never judged.

Finished Runs' idle agents are closed once idle for `idle_close_ms`. A Run with a
Disposition counts as finished. A message you type into a Claude agent restarts its idle
time, and `collie cleanup` says so. Queued Deliveries and open questions also keep an agent.
An agent named after its Operation closes once its Output is accepted and its Run starts
another agent, unless you typed into it. A different terminal
under the same name is never treated as the recorded Incarnation. Use an explicit
**Stop** to end a Run's agents when you are finished with them. A closed agent stays
closed; later steering offers the Run's Follow-up
([ADR-draft-a-finished-runs-idle-agent-is-closed](adr/draft-a-finished-runs-idle-agent-is-closed.md)).

An entry of the state directory that is no kind Collie knows is listed as kept and never
removed. [Schedules](#schedules) under `schedules/` are the host's own: listed as kept, and never swept.

`collie cleanup` lists what a sweep would remove now, with each item's size and the total,
and what Collie keeps and why. A listing is judged against the latest board the host has
built; a sweep builds its own and judges every item again, so a listing can overstate what
is left but never removes anything. `collie cleanup --apply` sweeps now; chat can do the same.
The Flock chat sweeps the Machine a `cleanup` names in its `machine` field, and refuses one
that names none while several Machines are reachable; Native chat sweeps its own Machine.
`collie --machine <machine> cleanup` lists another Machine's, and Desktop's **Clean up…** on
the Machines page shows every Machine's and sweeps the ones chosen ([Collie Desktop](#collie-desktop)).
A sweep asked again under its request answers with that sweep's report, whether it finished
or is still running, and never sweeps twice.
Every removal is judged again at the moment it is made, never forced, and recorded in the
state directory's `cleanup.jsonl` with when, what, how big, why and who asked, for 30 days.
Anything a sweep cannot judge is kept, with the reason.
The host can remember that it kept a Run's checkout or a worktree while its Git directory,
`HEAD`, the commit `HEAD` names, index, and lock file stay unchanged. It can remember a build
cache while those checkout details and the Live Run working there stay the same. It can
remember a Task while its Run records and references stay unchanged. Each sweep checks
which terminals are open and judges a Task again when all terminals that kept it have
closed.

The host spreads these rechecks over 30 minutes. A kept item may stay up to 30 minutes
after it could go. Of the items first kept in one sweep, a later sweep rechecks at most half
(or the one, when only one was kept) and leaves the rest to the next sweep, so in a crowd an
item can stay a sweep or more past those 30 minutes. A checkout kept because of another checkout is kept no longer than that
one ([#754](https://github.com/cego/collie/issues/754)).

## Short of memory

A Machine is **Short of memory** while its available memory is under `memory_hold` percent
of its total. Memory pressure (`full avg10` in `/proc/pressure/memory`, on Linux) is read
and said, but never holds work by itself
([ADR-draft-new-work-waits-while-its-machine-is-short-of-memory](adr/draft-new-work-waits-while-its-machine-is-short-of-memory.md)).
`memory_hold` is **Hold new work below free memory** under Settings, in Runs: 10 percent by
default, shared across the Flock. At 0 a Machine is never short. Each host reads its own Machine: Linux `MemAvailable` and
`MemTotal` from `/proc/meminfo`, and the pressure where the kernel has it; macOS
`kern.memorystatus_level`, the percent available, and `hw.memsize`, with no pressure. A
Machine whose memory cannot be read is not short.

While its Machine is short, a host starts three things only once it no longer is:

- an agent's launch, whether a Run's agent, a Fallback's successor or an agent started
  again, before any tab or pane is made for it;
- a Check pass the gate runs (a gate answered from an agent's pass on the same tree runs
  nothing, and does not wait);
- a `collie verify` command, from the CLI or an agent's tool alike.

Each reads the Machine and `memory_hold` again every 15 seconds, so lowering the setting, or
setting it to 0, lets it go at the next read. Nothing is refused, nothing fails or times out
because of the wait, and there is no option to start anyway: a human's `collie verify` and a
Schedule's start wait just as an agent's do. Nothing already running is stopped. A Run's
start never waits — its row and card appear, and its first agent waits instead — nor do a
steer, an answer, a hold, a stop, the Home's and the Flock chat, or Cleanup. A steer that
needs an agent launched waits like any other launch.

A Run that waits says so: its card reads
`Waiting for memory on vm-mk: 2.1 of 62.0 GB available.`, naming the pressure too where
that is high, and so do the record, `collie run show`, `collie_run` and `collie_herd`. The
Run's log gets a line when each wait begins, naming what waits and the reading, and another
when it ends, saying how long it waited. `collie verify` prints the same line before it
runs the command, and its result is the command's. A `collie verify` an agent asked for
that waits for memory does not spend that agent's Output budget, as an open question of
its does not; once the command starts, the budget runs again.

A Machine is **Short of disk** while a filesystem holding the state directory or the Run's
checkout has fewer free bytes than the start that asks keeps in reserve, read as
`collie doctor`'s `disk` check reads it, with no setting. Only free bytes count, never their
share of the filesystem. An agent's launch, and a compaction Collie is about to ask a reused
agent for, write little and keep 5 GiB; a Check pass, a `collie verify` command and a
measurement run builds and suites and keep 10 GiB. So with 7 GiB free agents still launch
while checks wait, and a full disk cannot eat the record that a compaction finished.
`collie doctor` warns below 10 GiB, so on a filesystem both read its warning matches the
first start that would wait. Doctor reads the state directory, the cache, Collie's worktrees
and the temporary directory; a start reads the state directory and its own checkout. So a
warning on the cache or temporary directory alone holds no start, and a checkout outside
Collie's worktrees, on a filesystem doctor does not read, can hold one while doctor passes.
A compaction waits for disk alone: it adds no memory. The wait reads again every 15 seconds
and the card reads
`Short of disk on vm-mk, waiting for space: / has 2.0 GiB free (2%).`; the Run's log says
`waited 15s for disk`. Free space with `collie cleanup --apply` or by removing what fills
the disk, and the work starts at the next read.

## Waiting for a Check slot

A host runs at most its **Check cap** of Checks at once: Check passes the gate runs and
`collie verify` commands, from any door
([ADR-draft-agents-and-checks-share-the-machines-cores-below-their-host](adr/draft-agents-and-checks-share-the-machines-cores-below-their-host.md)).
The cap is the Machine's `check_concurrency`; `auto` is one Check per 3 **Effective
cores**, rounded up, at least 1: 8 on 24 cores. Effective cores are the CPUs the host's
affinity allows (`Cpus_allowed_list` in `/proc/self/status`), lowered to the lowest cgroup
v2 `cpu.max` quota of its cgroup and every one above it, so a 4-CPU quota on a 64-core
host counts as 4. Off Linux they are the runtime's available parallelism.

A Check over the cap waits after memory and disk are read, as a memory wait does: its card
reads `Waiting for a Check slot on vm-mk: 8 running.`, as do the record, `collie run show`
and `collie_run`; the Run's log says what waited and for how long; `collie verify` prints
the line before it runs the command; and the waiting agent's Output budget does not run. It
checks for a free slot when a Check ends or after 15 seconds.

Before taking a free slot, a Check waits for CPU while the one-minute load average is at
least `cpu_hold` times the Machine's effective cores. With the default of `1.5` on 24 cores,
load 36 already holds a Check. The card reads `Waiting for CPU on vm-mk: load 62 on 24 cores.`
The Run's log and `collie verify` give the same reading. The Check leaves the slot free and
reads the load and setting again every 15 seconds. It starts on the first read below the
threshold with a slot free. The wait spends no agent's Output budget and never fails the Run.

Use `collie settings set cpu_hold 2` to raise the threshold to 48 on that Machine, or
`collie settings set cpu_hold off` to disable the CPU wait at the next read. A stop ends
the wait. Only Checks wait for CPU or a slot. Runs still start, agents still launch and
rising load never stops a running Check.

Every Run agent and every Check starts with a **Thread budget**: `GOMAXPROCS`,
`RAYON_NUM_THREADS`, `UV_THREADPOOL_SIZE` and `VITEST_MAX_WORKERS` set to the same number.
A Check placed in the work slice divides the effective cores by the Checks holding a slot
as it starts, including itself. The result rounds down to a minimum of 2. On 24 cores, a lone
Check gets 24, the second gets 12, and the third gets 8. Each Check keeps its starting budget.
Sibling scopes compete for CPU time at equal weight. Actual CPU shares also depend on where
the scheduler can run their workers and on other work on the Machine. On vm-mk, three
overlapping lint Checks each got roughly a third of their combined CPU time. With workers
that ran continuously, the first Check got about half.

Unplaced Checks and Measurement commands get the cap share, max(2, floor(effective cores / cap)),
which is 3 on 24 cores at `auto`. Measurements start directly to collect CPU time and peak
memory from the command. They skip the cap when starting, and their running rows count toward
it. The running-Checks row records the starting budget. A new Check waits for memory based on
measured availability, so a Check's extra workers count against `memory_hold` as they use it.

A Run agent gets the cap share whatever is running. An agent lives for hours, so the Checks
running when it launched say nothing about the Machine while it works, and agents are not
capped: twenty agents each sized to a near-idle Machine would oversubscribe it as soon as
they build at once. Heavy work an agent runs through `collie verify` gets a Check's budget.
Collie's value replaces one the host inherited and one a role's `agent_profile` env sets.
The chats are yours and are started without it.

On Linux with a systemd user manager, the host moves itself into a scope of its own in
`collie.slice` as it starts, however it was started, including `collie host --dir` in a
terminal, at systemd's default weight; each Run agent's pane command and each Check pass or
`collie verify` command runs in a scope of its own in the **Work slice**. A supervised Check
enters its scope through its supervisor. The work slice is `collie-work.slice` inside
`collie.slice`. Collie sets the work slice's `CPUWeight=20` once per host,
with `systemctl --user set-property --runtime`: when the Machine is saturated the host gets
five times the CPU of all its work together, and the work still has every core the host
leaves. Each scope is started with `CPUWeight=100`, systemd's default made explicit, because
systemd turns on CPU weighting below a slice when a child sets a CPU property. Without a
scope weight, individual processes compete for CPU time and more workers can earn a Check
a larger share. The chats are yours and are not placed in it. Collie finds the user manager by
running `systemd-run --user --scope true`. On systemd 254 and later, as `systemd-run --version`
reports it or when it reports none, it passes `--expand-environment=no` to the probe and every scope so a `$` in a command reaches it as written; older
systemd has no such flag and never expands. Where the probe fails, the weight cannot be
set, or on macOS, the work is not placed and runs at normal weight. `collie doctor`'s
`work slice` check names the slice and its weight, or says the work runs at normal weight
and why. Collie sets no memory or IO
limit: those are yours to set on `collie-work.slice`, as
`systemctl --user set-property collie-work.slice MemoryHigh=48G`.

To free memory, stop a Run you can spare, whose waits end with it and which then launches
and runs nothing. Finished Runs' retained agents also need an explicit Stop. You can
also take down whatever else holds memory, such as a stack an agent left running in a
local cluster. Collie does not name what else holds the memory.

`collie doctor`'s `memory` check gives the reading, as `8.1 of 62.0 GB available (13%)`,
with `, pressure 0.0` on Linux. While the Machine is short it is a `!` warning that names
the agents [`collie cleanup`](#cleanup) would close, with `collie cleanup --apply` as the
fix, or says there are none, with no fix. Memory that cannot be read is a `!` warning saying
where it was read from. It never fails the run.

## Usage

Each Machine's host reads how much of its Claude and ChatGPT **Subscriptions** is used
([ADR-0049](adr/0049-work-goes-to-an-agent-with-usage-left.md)), per window: the 5-hour
session, the week, and a model's own week where the plan has one. `collie usage` prints it,
the Control Plane's header names each Subscription's busiest window, Desktop's Usage page shows
it across the Flock, one entry per account ([Collie Desktop](#collie-desktop)), and chat runs the command
when you ask how much is left. `collie usage` also names, for each unfinished Run's agent,
where a Fallback would move its work, as each card does
([`fallbacks`](#settings)). A Project's Manager is judged the same way before each wake, along
`manager.agent` and `manager.fallbacks` ([Project Managers](#project-managers)).

The numbers come from where the harnesses' own `/usage` and `/status` get them:

- **Claude**: the usage endpoint Claude Code's `/usage` reads, called with the login Claude
  Code keeps on this Machine (`~/.claude/.credentials.json`, or under `CLAUDE_CONFIG_DIR`;
  the Keychain on macOS). Collie only reads that login, and never refreshes or writes it:
  once it has expired, the reading says so until Claude Code next runs and refreshes it.
- **Claude agents Collie started**: their status lines report the session and weekly
  windows after every response, and the newest of them wins over an older endpoint reading.
  So while an agent works, the reading is as fresh as its last response.
- **ChatGPT**: Codex's app server, asked through a running Codex agent's own where there is
  one, and a `codex app-server` started for the one question otherwise.

Nothing polls. The host asks only when something wants the numbers — `collie usage`, the
board, Desktop — and calls each endpoint at most once every five minutes; between calls it
answers with the last reading and its age. The board asks at most once every 15 seconds,
however often it redraws, and the host reads again only the status lines that changed since
it last read them. An endpoint that refuses is left alone for as
long as it asks (five minutes where it does not say), and one that does not answer within
ten seconds becomes a problem; either way the last good windows stand. A window whose reset
has passed counts as unused, whatever was read before it. Each reading says when it was
true, where it came from, or why there is none — a login that expired, Codex not installed
or not logged in. Machines logged in to one account each read it for themselves; a reading
names the account by its id, never its email, because one email can hold a personal plan and
a team seat.

What a Run itself used is its token ledger, in `collie run metrics` and the chat's
`collie_run`: each request its agents made, read from the harness's own records, by step,
by commit, by agent session, and the part that went to recovery. A category the harness
does not report reads `unavailable`, not 0, and each session lists its start-up context
by part, in characters ([Metrics](cli.md#metrics)). Usage is recorded, never enforced.

An agent can also run out in the middle of its work
([ADR-0049](adr/0049-work-goes-to-an-agent-with-usage-left.md) D8): Claude Code says it
stopped on its limit, or its status line shows a window at 100%; pi stops on a usage-limit
error; or this Machine's reading says the Subscription is Exhausted for its model. If it has
not written its Output yet, Collie closes its tab — Claude would otherwise carry on in the
same checkout at the reset — and opens a new one in the Task's workspace on the next agent
with room, given the same work with a hand-over at the head of its prompt: what the earlier
agent changed is in the checkout, and where its conversation is. The Run's log says
`build: claude/opus ran out (session 100%, resets 15:45) — continuing on codex/default as
<agent>`, and the Run's record lists both agents, the new one saying what it fell back
from. The new agent takes the old one's place for later work that names it, such as the
next slices of a build. A transient rate limit or an overloaded API moves nothing, nor
does a harness that will not start or is signed out: the Run parks with its reason. A turn
that dies on an error its harness will not retry — an expired login, a refused account, a
server error after the harness's own retries — parks the Run at once, quoting the
harness's message, and leaves the agent open. Fix the harness and tell the agent to carry
on; Collie keeps collecting its Output, and the Run goes on when it is written. pi and
Claude Code report such a stop; Codex and OpenCode do not yet. Where nothing has room, the
agent is left where it is, and the Run waits for it, parking after its collection time with
when each Subscription resets.

That wait rechecks the fallback chain. A Subscription that ran out becomes eligible again
when its recorded limits reset, or when a reading no more than five minutes old for the same
account, taken after it ran out, shows those
limits in a later window with room. The old agent is stopped before its replacement starts
on the same work. Missing or unreadable readings, and a healthier reading of the same
window, do not erase the earlier exhaustion.

Older incidents without an observation time can recover at their recorded reset, or get
one retry from fresh current capacity: a successful reading for a known current account,
with every applicable window healthy and at least one reset later than the saved reset.
That permits a bounded retry; it does not prove which old account or window recovered.
If the replacement exhausts its quota, its newly recorded observation prevents another
such retry, even when its usage source is unreadable. Ambiguous, stale or incomplete
readings and old incidents without a known reset keep waiting. Replay invents no past
observation time and does not repeat a recorded launch.

While that wait is active, a dead server or a lost core terminal does not restart the
exhausted agent. Recovery still starts agents on other Subscriptions. If a tool writes valid
Output while its agent is being stopped for a fallback, Collie keeps that Output after the
old agent is proved quiet and starts no replacement. That decision is recorded, so replay
does not start the work again.

Usage is data: it never refuses, holds or delays work.

## Troubleshooting

**A change to Collie has not taken effect.** Run `collie upgrade`, or the
[install line](#install) again — either one. Both place the release into `~/.collie/release/`
and both end in the same `prepare.sh`, so both bring the runner and shim,
the operator skill and the skills up to date. Every step skips what is already in place, so
re-running is cheap.

Nothing already running has to be restarted by hand. The host is replaced by the first
client of the new build, the host starts the board again on the new binary, and the
Home chat's Collie tools are answered by the new binary from the next call on. Only a tool
the new build added or renamed needs the chat's `/mcp` to reconnect before it shows up.

**Something is missing and you would rather not find out mid-run.** `collie doctor` checks
every prerequisite at once — hc and its answering core, the runner and
the shim's directory on PATH, the skills and harnesses your workflows name,
whether this checkout is behind its remote, which Projects root a Run started from the Home
is rooted at and where that came from (`projects.root` in `config.json`, else `GITTE_CWD`,
else your home directory, which is shown as `!` with the fix of setting `projects.root`),
whether `glab` is logged in, and — where any checkout under the Projects root is on GitHub
— whether `gh` is installed and logged in to github.com; and prints the command that fixes each. It exits non-zero when any check fails. Helle credentials and a
Linear MCP in Claude Code are reported too, as `!` when they are set up and not working, and
never fail it: see [Optional integrations](#optional-integrations). It also names the
workflows here: every one a user or project entry overrides — which is what a run in this
project would actually do — and every persona that will not load, with why. Nothing is
edited: they are yours.

**A card has been silent for hours.** Look at its agent's pane first: an agent at a harness
dialog is waiting on something only you can see. `collie run show <id>` says what the run
is waiting on, and one that parked on a pane that would not take a prompt says so —
`collie run resume <id>` then hands the same prompt to the same agent.

**A workflow fails validation before any tab opens.** That is by design — a module that
will not load, will not construct or will not compile is caught up front. `collie workflow check` reports the same problems
without starting a run, and names the file.

**A skill is missing.** Skills are a prerequisite, like the harness binary. The error names
the skill and the command that installs it, and `collie upgrade` reinstalls the whole set.
See [Authoring](authoring.md#skills) for how a workflow refers to one, and
[the skills](#the-skills) for where they come from.

## Finding a Run's material

Open **Artefacts** in Desktop's navigation to search across retained Runs and Machines,
including earlier Runs absent from today's board. Filter by Run, kind, role, or unseen
revision. Coverage shows Machines that could not be searched. Select **Open** to inspect a result on its owning Run; **Back** returns to search.
Where a Machine keeps a Project's artefacts, the search includes them, a **Project** filter
narrows it to one Project by name or as `machine:project`, and such a result names its owner as
"Project <name>"; **Open** shows it on that Project's About with the artefact open.
See [Finding material across Runs and Machines](artefacts.md#finding-material-across-runs-and-machines)
for stale results, owner qualification, and CLI/chat routes.

The **Artefacts** fold under the record's **Evidence** tab brings together attachments, plan files, evidence files,
and handoffs. Select an item to inspect its retained revision, or use **Open** and **Save**.
Images, Markdown, and text have native previews; supported videos play inside the record.

The fold distinguishes unseen material from updates to previously seen material. Old
creation dates remain unknown where no trustworthy record exists. Missing sources can
still have retained content. See [Inspecting a Run's material](artefacts.md) for receipt
semantics, codec support, refresh limits, and the implementation's evidence mapping.
