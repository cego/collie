# Collie — Context

## Glossary

**Workflow** — A TypeScript module saved as `<id>.workflow.ts` whose default export is its definition: its public id, what it takes and gives back, what it declares — hints, outcome, checkout, whether it closes after reporting, offers and the agents it prefers — and `run`, ordinary Effect code the host executes as a Run. It asks an agent with `agentWork`, a human with `ask` and another Workflow with `child`, each when the work reaches it, and composes everything else as ordinary TypeScript. Found where it was saved (see **Layer**); a shipped Workflow is one more module and gets nothing a user's does not.

**Operation** — One piece of agent work inside a Run, named by the Workflow that asks for it. The name is its identity: the agent's name, its prompt and Output files and the Activities that make it durable come from it, so it is stable within a Run and differs from every other. It has a role, injected as a Persona, a Harness, a Model, optionally the Skill it starts, and the schema its Output must decode against. An agent it starts gets a terminal of its own in core, labelled with its Run, Operation and Task; an operation that reuses an agent opens nothing.

**Step** — One declared piece of a Workflow's work: an agent's (an **Operation**), a question to a human, another Workflow, or a check. Like a Prefect task, it is made where its work is written and called from `run` when the work reaches it. Its metadata is what a reader needs before it runs: its id, title, description, kind, role, and what it produces. A definition may list the **path** it expects its Steps to take. The path is a forecast, never a precondition: a Step called off the path still runs, and a path Step the Run never reached ends `not run`. A Step called once per item has a run per **Slice**, and one a loop calls again has a run per round. A Workflow that declares none still runs, and its Steps are its Operations, questions and children as they happen. A Step can be paused before, so the Run holds as its work reaches it, and given a note its agent reads before its next prompt ([ADR-draft-a-step-is-declared-where-its-work-is-written](docs/adr/draft-a-step-is-declared-where-its-work-is-written.md)).

**Trust** — A Harness's own answer to "may I work in this directory". Collie grants it for an agent's directory before that agent's harness starts, by default, without a duplicate Collie question. `never` leaves the question to the harness.

**Permissions** — Who decides whether an agent's tool call runs: the harness's own automatic review (`auto`, the default, which starts each agent in its harness's auto mode), no one (`bypass`, which an operator opts into, and which is auto mode wherever the harness's managed settings forbid it), or the harness's prompt in the agent's own pane (`harness`). Trust is answered once per directory; this is decided per agent start, and an operation may name its own mode. Trust is about the directory, Permissions about the calls made inside it. Under `auto`, a Claude agent's review is told which Run it serves, the branch that Run created where the forge says it is unprotected, the words a human started it with, and each step's **Clearance**. Collie adds no permission rules of its own (ADR-draft-what-a-run-authorises-reaches-auto-mode).

**Skill** — A named routine the harnesses share. Installed globally by the skills.sh CLI (`npx skills add … -g`) into `~/.agents/skills`, which is the standard location every harness but Claude Code reads directly; Claude Code gets an explicit symlink from the same CLI. An operation names the one it starts, and the prompt is sent as `/<skill> …`: many skills refuse an agent that starts them itself, and only the human's channel may invoke those.

**Persona** — Harness-agnostic instructions injected when an agent starts (e.g. implementer, reviewer). Not a harness-native config file.

**Panel** — The seats a Workflow's definition gives a role (`agents.roles.<role>`): one, or a list. A **Seat** is an agent (harness, model, effort) and optionally the Persona it is started as and the instructions it is told in place of the work's own. `panelOf(role)` reads it and `agentWork({ seat })` sits work at a seat; what a workflow does with the seats is its own. A fork moves or adds seats and keeps everything else the original's.

**Harness** — The agent CLI an operation's agent runs in (claude, codex, opencode, …). Decided with its Model and effort, layer over layer: the user's default, the Workflow's own, the Run's, a scope around the work, the operation's own. Then, if its **Subscription** is **Exhausted**, it moves along the **Fallback chain**. Switching it keeps no Model chosen for another. An agent already running cannot switch; a **Fallback** gives its work to a new agent instead.

**Model** — The model a Harness is asked to use, decided with its Harness. One the Harness does not take is refused before any Tab opens; left open, it is the Harness's own default.

**Harness catalogue** — The models and efforts each Harness installed on a Machine says it offers, read from the Harness itself by that Machine's host: each model's id, name, description, the efforts it takes, its default effort and whether the Harness hides it. A Harness that is not installed is absent. One that cannot be read says why, and its catalogue is Collie's own table instead. The `models.<harness>` setting adds a model a Harness hides. Read again at most every 30 minutes. `collie models`, chat and Desktop read the same catalogue.

**Model pool** — The shared `models` setting: a comma-separated list of enabled `harness` or `harness/model` entries that **Auto-routing** picks from. Empty by default, which keeps the single `harness`/`model` default (`claude`/`opus`). When `models` is unset and legacy `fallbacks` is set, Collie unifies the configured default and `fallbacks` into the pool on read ([ADR-0068](docs/adr/0068-work-routes-by-role-and-domain-across-a-model-pool.md)).

**Work domain** — One of `frontend`, `design`, `backend`, `devops`, `performance`, or `general`. Resolved per Operation from: (1) an explicit `domain` option or a ticket's `**Domain:**` header, (2) `.collie/project.json`'s `domain` field, (3) deterministic top-level repository stack markers, or (4) an opt-in Gemini Decisions classifier (`decision_api_key` or `GEMINI_API_KEY`, and `decision_model`, defaulting to `gemini-decision-2`) when earlier steps return `general` and a prompt summary is present, failing open to `general`.

**Auto-routing** — Choosing the highest-ranked eligible Model from the **Model pool** for each Operation's `(role, domain)` pair, with the remaining pool models forming its fallback chain before global `fallbacks`. `role_models` overrides individual `<role>` or `<role>:<domain>` entries without forking Workflows; explicit Workflow overrides, Run flags, `withAgents`, and call options win above both. `reviewer` Operations prefer a cross-vendor provider when given the builder's or planner's provider. Every `.agent` Activity records `{ role, domain, source }`, and `collie routing` prints the live resolved chains for the Machine ([ADR-0068](docs/adr/0068-work-routes-by-role-and-domain-across-a-model-pool.md)).

**Connection** — A service a Workflow uses and a Machine is logged in to: GitLab, GitHub, Linear, Helle or Slack. Slack is the human's own hand: it posts notifications and approval requests, reads a merge request's message, and reacts as them; Collie has no bot. Its reading is `ok`, `absent` (not set up), or `broken` (set up but not working). An `ok` reading names the account; another reading names its fix. For Linear, the account is the configured MCP server's name; finding that configuration does not verify OAuth. Desktop combines the Machines' readings and names a Machine whose login could be given to one that lacks it. This is a service login, separate from an **SSH connection** that carries traffic between computers.

**Subscription** — The paid plan a Harness's login draws its usage from: `claude` (Claude Pro, Max or a team seat, through Claude Code's login) or `chatgpt` (ChatGPT, through Codex's login). It belongs to an account, not to a Machine. Machines logged in to the same account share one Subscription. Each of those Machines reads it for itself. An account is known by its id, never by its email alone, because one email can hold a personal plan and a team seat: Claude's by its organization and account, ChatGPT's by its account id and the login's email, because that id is the workspace's and every seat in it shares it. `pi` and `opencode` draw on the one their model's provider names (`anthropic/…`, `openai-codex/…`). Any other provider draws on nothing Collie reads. Not model-call usage, which Collie records as telemetry.

**Usage reading** — A Subscription's windows on one Machine. Each window has its length (a 5-hour session, a week, a week of one model), how much of it is used, and when it resets. A reading also says when it was read and from where: Claude Code's own usage endpoint, Codex's app server, or the status line of a Claude agent Collie started. The host calls each endpoint at most once every five minutes, and backs off when one refuses. Running agents' status lines keep the reading current between calls. Every door asks the host. A window whose reset has passed counts as unused.

**Token ledger** — A Run's model-call telemetry: per-request token events (`collie_run_usage_events`) and per-model summary totals (`collie_run_usage_totals`) kept in `host.db`, deduplicated by request and session key and updated atomically per turn. Distinct from a Subscription's **Usage reading**, which measures plan quota windows rather than per-Run model-call counts. Live Runs and History Runs archived for 30 days or less keep full per-request events; older History Runs retain their per-model summary totals until **Cleanup** forgets the Task.

**Exhausted** — A Subscription with a window that applies to the Model and is used up: fully used, or reported by its source as reached (Codex's `rateLimitReachedType`, or its saying ordinary included usage is not allowed; a spend limit on credits beyond included usage is not used up). Its reset must still be ahead. A Subscription with no reading is never Exhausted. Being Exhausted never refuses or delays work. It only decides which agent does the work.

**Fallback chain** — The human's `fallbacks` setting: an ordered list of `harness` or `harness/model` entries, shared across the Flock. It is tried after whatever the work itself prefers, including a Workflow's own `otherwise`. It is empty by default. A **Project Manager** has a chain of its own: its agent (the Project's override, or else `manager.agent`), then `manager.fallbacks`, judged by the same rules before each wake; a move along it is a **Rotation**. The **Flock chat** has none.

**Fallback** — Work moved to the next agent with room because its agent's Subscription is Exhausted. If that is known before the agent starts, the recorded choice is simply another agent. Mid-work, Collie stops the agent and, once it is **Quiet**, starts a new one on the same operation, with the same prompt and a **Hand-over**; one that is not Quiet parks the Run on `predecessor-not-quiet` until it is. The new agent also takes the old one's place for later work. A Fallback is recorded with what it fell back from and why. A **Project Manager**'s Fallback is a **Rotation**.

**Hand-over** — What an agent taking over another's work reads first: one record the host builds, kept in the Run's records under a revision number, with every earlier revision kept too. The host fills in the Run, step and ticket; the outgoing agent and its **Incarnation**; the **Intent**'s goal and constraints; the plan revision, a digest of the plan directory; the branch, base and head, and whose any uncommitted work is; the ticket's criteria, each claimed met where the work's last Output answered it as met, beside the ids of the passing records at the head that answer names, or "claimed, unproved" where it names none; the Checks still owed; open findings by ledger id, and in a fix's hand-over the head they were reviewed at, so `git diff` from it shows what was done since; pending questions with their choice ids; and where the outgoing transcript and the Run's reports are. The outgoing agent adds only what its last Output said: its decisions, the approaches it rejected and its next action, absent where it wrote none, such as a Fallback mid-turn. When it goes out, its head, plan revision and whether there is uncommitted work are checked against the checkout: if any changed it is rebuilt once, and if it still does not match the Run parks on `hand-over-stale` and no agent starts. It goes out once per new agent, in that agent's first delivery, and it never repeats the progress the prompt carries. It is never proof: the gate reads the journal. A quota **Fallback** uses it. It also carries the **Task notes**: the comments and decisions humans posted on the Task after the Run's pin. A **Slice**'s agent gets it trimmed: the ticket, one line per accepted Slice, the Checks, the branch and head, and the Task notes, with no transcript, findings, questions or reports.

**Input** — A value a Workflow needs (plan directory, diff target, goal). Only the **Launch flow** infers one, for a human, from context (branch, cwd, earlier plan Runs, glab), and a Run records which of its Inputs were inferred and which were given. An agent's start — chat's Collie tools or `collie run start` — gives every Input explicitly, an optional one as an explicit empty, and a start missing one is refused with what would fill it.

**Attachment** — A file given to a Run beside the words that asked for the work: a
screenshot pasted into the Flock chat, a file a chat found on this computer or a Machine, a
file named with `--attach`. Named by its path on the Run's Machine — a file that is not
there yet is uploaded once, through that Machine's host — and copied by the host into the
Run's own directory before the work it came with starts or the steer it came with is
delivered. Every agent prompt of the Run lists each one with its path on that Machine, and
a Run starts with copies of the attachments of every Run in its **Lineage**. A start,
follow-up or steer a chat carries out takes the attachments of the human's message that
asked for it unless it names others. Not an **Input**: no Workflow declares one, so every
Workflow gets them unchanged. Not **Evidence**: it is what the work was given, not what it
proved. In the Flock chat it is also what the model is shown — an image, a PDF, a text, or
a name, size and path — and Desktop keeps a copy, so the conversation still shows it after a
restart ([ADR-0046](docs/adr/0046-an-attachment-is-uploaded-once-and-belongs-to-the-run.md)).

**Output** — A structured JSON file an agent writes to the Run directory for one operation (e.g. a review verdict + findings). It is decoded against the Workflow's schema before anything believes it, and one that does not decode buys one repair. One still unusable after its repair parks the Run at its Step, and a resume reads the file again before giving one more repair. On the **Slice** path a rewrite failing on a new problem buys another repair, up to three, before it parks as **No progress**. Workflows read Outputs, never terminal text. Collie waits for it against the agent's idle time only: while core reports the agent working or blocked, a question it asked is open on the Run, or a `collie verify` it asked for waits while its Machine is **Short of memory**, the budget does not run (ADR-0062). When the budget runs out, the Run is parked and keeps waiting: an Output written later is collected without a resume (ADR-0062, amended 2026-10-19).

Managed server health has a separate readiness deadline. A terminal reporting
working or blocked does not pause that deadline while its server remains unhealthy.
A health park keeps collecting usable Output. Recovery requires proof that the
owned predecessor is Quiet and preserves unresolved Delivery receipts.

**Finding status** — `open`, `fixed`, `disputed` or `obsolete`, for one finding with a stable
id, anchored to the head it was judged at and the note that posted it.

**Finding disposition** records what somebody did with a finding in Collie. A dismissal
records its reason. Taking records the offer and child Run that received it. Reopening a
dismissal restores the finding's review status. A review's finding status still records the
judgement at the reviewed head.

**Selecting offer** — An Offer over one or several actionable findings of a Run, named by
stable ID. The host resolves the selection, gives the child that work and records which child
took it. A retry of the same request recovers the same child and disposition.

**Herd** — One herdr-core session: every terminal in it. The scope of the board, the
conversation, proposals, the budget and elections. Keyed by the canonical path of core's
socket, never by a directory. A Task records its Herd, and a Machine's host reads that
Machine's core session. **Session** keeps its own registry meaning below.

**Machine** — One computer's Collie: one state directory, its one host, and every Herd on
that computer. Known by its **installation id**, which the first host to own the state
directory writes into it and every later host keeps, so two routes to one state directory
are one Machine. Desktop names it by the name of the first core machine that
reaches it, or by the hostname for Local, and adds its SSH target where two share a name.
A computer Desktop reaches that has no Collie yet is known by its core name until a host
there reports an installation id. The installation a host serves is a separate thing,
which `identity` calls `root`. Core's machine list (`hc machine ls`) is the roster for the
CLI and Desktop, and its names key pairings. Every agent runs in a core terminal; no
setting selects another terminal backend.

**Short of memory** — A Machine whose available memory is under `memory_hold` percent of
its total (10 by default; 0 never), or, on Linux, whose memory pressure (`full avg10` in
`/proc/pressure/memory`) is 10 or more. While it is, its host starts no agent, no **Check
pass** and no `collie verify` command. Each waits, says so on its card and in its Run's
log, and starts once the Machine is no longer short. Nothing running is stopped, and a
Run's start, a steer, a stop, the chats and **Cleanup** never wait. It binds a human's
start as it does an agent's, and no count of Runs or agents is capped; Checks are held to
the **Check cap** (ADR-draft-new-work-waits-while-its-machine-is-short-of-memory).

**Short of disk** — A Machine where a filesystem holding the state directory or a Run's
checkout has fewer free bytes than the start that is asking keeps in reserve: 5 GiB for an
agent's launch or a compaction, 10 GiB for a **Check pass**, a `collie verify` command or a
measurement. Only free bytes count, never their share of the filesystem. The starts
**Short of memory** holds wait for it the same way, and so does a compaction Collie is about
to ask a reused agent for; `collie doctor` warns below 10 GiB
(ADR-draft-new-work-waits-while-its-machine-is-short-of-memory).

**Effective cores** — The cores a Machine's host may use: those its CPU affinity allows,
lowered to the lowest cgroup v2 `cpu.max` quota above it. May be fractional
(ADR-draft-agents-and-checks-share-the-machines-cores-below-their-host).

**Check cap** — How many Checks a host runs at once, its Machine's `check_concurrency`;
`auto` is one per 3 **Effective cores**, rounded up. A Check over it waits for a slot.
_Avoid_: CPU admission.

**Waiting for CPU** — A **Check pass** or `collie verify` leaves its slot free while the
Machine's one-minute load average is at least `cpu_hold` times its **Effective cores**.
The Machine setting defaults to 1.5 and `off` disables the wait
(ADR-draft-agents-and-checks-share-the-machines-cores-below-their-host).

**Thread budget** — The thread count each Run agent and Check is started with, in
`GOMAXPROCS`, `RAYON_NUM_THREADS`, `UV_THREADPOOL_SIZE` and `VITEST_MAX_WORKERS`. A Check
placed in the **Work slice** gets max(2, floor(**Effective cores** / the Checks holding a slot
as it starts, itself included)) and keeps it. Unplaced Checks, **Measurement** commands, and
Run agents get max(2, floor(**Effective cores** / **Check cap**)). Agents keep the cap share
because they are uncapped and can outlive the Checks running at their launch.

**Work slice** — `collie-work.slice`, the systemd slice inside the host's `collie.slice`
where each Run agent, Check pass, and `collie verify` command runs in a scope of its own.
The slice has `CPUWeight=20` and each scope weighs 100 against its siblings. Placement
requires a systemd user manager. Chats and Measurement commands run outside the slice.

**Installation** — What a Machine runs Collie from, which `identity` calls `root`. A
**release** is placed in the Collie directory's `release/` by the runner that carries it,
and an upgrade replaces it whole without git. A **development checkout** is a clone of
Collie built from source and prepared with `prepare.sh`. Only git upgrades it;
Desktop and peers never do. A clone at the Collie directory itself is an install from before
ADR-draft-an-installation-is-the-release-its-runner-carries, and its next upgrade migrates it to a release.

**Collie directory** — `~/.collie`, or `COLLIE_DIR`: Collie's folder on a computer. Its
`release/` is the **Installation**. Its `user/` is the human's: the user **Layer**,
`config.json` and settings. No upgrade writes `user/`. Its `kept/` holds edits found in a
release before an upgrade replaced it (ADR-draft-an-installation-is-the-release-its-runner-carries).

**Flock** — Every Herd on every Machine paired with this one, or reached by **Desktop**.

**Peer** — A Machine paired with this one, known by its installation id and named by
core's name for it. A peer this one can open a connection to listens and is dialled; one
it cannot, such as a laptop, keeps a link open to it and is reached back over that link.
Each host keeps a relay socket for each peer, `peers/<name>.sock`, that speaks what
`host.sock` speaks ([ADR-0057](docs/adr/0057-a-machine-reaches-another-over-a-paired-link.md)).
A link's **transport** is `direct`, to the peer's port, or `ssh`, through the Machine's
**SSH connection** where the network refuses the port. Either way it carries the same
pinned TLS and secret, so SSH only carries the bytes. Each connect tries direct first, and
no setting chooses (ADR-draft-a-blocked-link-rides-the-machines-ssh-connection).

**Pairing** — The record each side of two **Peers** keeps in `peers.json`: who the other
is, which side dials, and the secret and certificate the link is authenticated with. Made
by itself the first time Collie reaches a Machine it has none for, over that Machine's
SSH login. A paired Machine missing from core's roster stays paired and is shown as not
added. `collie machine forget` unpairs it and removes it from core without stopping work
on that Machine.

**SSH connection** — The one SSH login a computer keeps open to a Machine. Its control
path is named by this computer's host, and ssh keeps it open after whatever opened it
exits. The link's `ssh` transport, Desktop's SSH route, Go to pane and pairing all ride
it, so a connection that is lost costs one approval. Only a front door that can show a
login opens one: Desktop, or a `collie` command that reaches the Machine. A host only uses
an open one, through ssh's control commands, and never logs in
(ADR-draft-a-blocked-link-rides-the-machines-ssh-connection).

**Local** — The Machine Desktop runs on, reached through a bridge it starts without SSH and
named by its hostname. Otherwise no different from any other Machine.

**Desktop** — The Collie desktop app: one more front door over each Machine's board, which it
reaches through `collie bridge` started as `desktop`. Not "native", which already means
harness-native (**Native chat**) and Effect-native.

**In sync** — A Machine that has everything **Desktop** gives its Flock: it is live, it runs
Desktop's Collie version or a newer release, it holds the latest edit of every shared
setting and every shared definition, it was given the credentials Desktop holds now but those its onboarding skipped, and `collie doctor` finds it onboarded. A Machine on a
development checkout, which nothing upgrades, is never behind on its version. Each part is
read from what the Machine's host and doctor last told Desktop, and from what Desktop last
gave it. A Machine that is not in sync is **behind** on each part it lacks, and each has its
own fix. Paired hosts keep settings, shared definitions and release versions level without Desktop.
Desktop also brings a Machine level as it connects and gives it credentials, so one that
stays behind is one where that failed. Not "up to date",
which is Desktop's own check for a newer release of itself.

**Machine rule** — The human's own words, kept in Desktop's settings, about which Machine
work goes to: "frontend work is on the laptop, everything else is on the vm". The **Flock
chat** is given it with every message, beside the Machines Desktop reaches at that moment and
which of them is this computer, and names the Machine a start goes to from it. Collie never
interprets the words itself, and a start that names no Machine while several are reachable
is still refused. Only the Flock chat chooses between Machines, so the rule is Desktop's
and no Machine is given it. Where the Run lands on the chosen Machine is still decided by
placement ([ADR-0033](docs/adr/0033-a-run-started-from-the-home-is-placed-not-asked.md)).

**Standing direction** — The human's own words on how they like to work, kept for every
chat in the shared `standing_direction` setting beside the **Machine rule**: "stage only;
production waits for my go". A chat is given it with every message, dated by its last edit,
with the standing of something the human said earlier and no more: it is never
**Authority**, a **Go** or a **Confirmation**. Only the human writes it, in Settings or by
asking a chat to keep or change it; an edit from a Run's agent is refused. At most 4,000
characters. A rule about one repository belongs in that workspace's defaults. A chat can draft
it with the human: from their own sessions, read only on their click in Desktop, or from five
fixed questions. The draft is kept only as text the human accepted
([ADR-draft-a-humans-standing-direction-outlives-the-chat](docs/adr/draft-a-humans-standing-direction-outlives-the-chat.md)).

**Home** — The Herd's own place, which has no checkout: one core terminal the Machine's host keeps there, `collie-chat`, which holds **Native chat**. The host starts it when it starts and once more, under the same name, whenever it ends. It has no Run record.

**Native chat** — The Herd's conversation, held in an ordinary Claude Code or Pi session in
the Home's `collie-chat` terminal. The harness owns the editor, the streaming, the history and the
compaction; Collie owns which harness, which session, and what the model may reach. Each start
is a new session Collie mints, never whichever session ran last in a directory. Its whole reach is **Collie tools**.

**No progress** — What stops a Run on the new implement path. Two rounds in a row on a **Slice**, the gate or delivery end with the same failing **Check** or blocking finding, and nothing it points at changed between them: the commits, for a Check or a finding about files, or the merge request's description as the forge holds it, for a finding about the description; or three rounds on a Slice each bring back a failing **Check** or blocking finding from the round before; or a Slice has had six rounds without being accepted. A finding about the merge request's description is never a Slice's or the gate's: it is carried to delivery, the only step that may update a merge request. Transient failures never count.
_Avoid_: stuck, failed, gave up.

**Task note** — What a human says about a **Task** while its Run works. It is read by the next agent at its **Hand-over**, never typed into a running agent's pane.
_Avoid_: steering a pane, injecting a message.

**Task chat** — A conversation about one **Task**: Claude Code's own TUI in a core terminal on the Task's Machine, started by the Task's host when asked and found again while it lives, at most one per Task. Opened with a `workspace` (ADR-draft-a-task-is-planned-in-its-own-chat), it plans before any Run: at the Projects root, or in a planning checkout of the named checkout when the Task has no Run checkout on disk, a worktree detached at its default branch's head in the Task's folder. Opened without one, it runs in the Task's worktree, or a folder of its own when none is on disk. It is seeded from its **Task context**, and keeps each message the human sends as a Task note. It is how a human talks about a Task's work: a Run's own agents are never spoken to, and opening "an agent" from a Task opens a Task chat, never a Run's agent resumed. Against a host that cannot start one, Desktop draws the conversation itself. It writes its plan to the **Task spec**. Questions from the Task's build reach it as **Collaboration Threads**, answered with `collie_reply`.
_Avoid_: takeover, resuming a Run's agent, loop agent.

**Flock chat** — Desktop's conversation about the **Flock**: one live conversation per scope
at once (earlier ones can be reopened), a session of the harness Desktop's Settings name
for it — the user's own Claude Code (the default), Pi or Codex — driven from Desktop's main
process, on the model Settings name or else the harness's own default. A conversation is
held on one harness: a new model keeps it, a new harness starts a fresh one. It acts for the human with the tools a **Project chat** has: it prefers to turn long work
into a Task, so the conversation stays free, and sends a question about a **Project** to
that Project's Manager through `collie_ask_managers`, saying so. It reaches Collie through
**Collie tools**, this computer through that harness's own file and shell tools, and each
Machine's files through `collie_read`, `collie_glob`, `collie_grep`, `collie_write` and
`collie_edit`; none of them asks first
([ADR-0011](docs/adr/0011-the-conversation-is-a-native-harness.md), amended 2026-12-15). It
hears the **News** no listening **Project chat** can take. Its Collie and file tools are
answered by each Machine's host over that Machine's `chat` channel, and name everything
`<machine>:<id>`, a file `<machine>:<path>`. Beside each Home's Native chat, never instead
of it.

**Project** — An operator-named scope for related **Tasks** and their **Runs**. Projects
are peers in a flat list, and each can stand alone or draw planning context from a linked
Linear project. It may name one repository by its forge identity, as context for its
**Backlog**, **Suggested Projects** and description; it never bounds which Tasks it holds.
It has a **Backlog** and carries a **Project description**. [ADR-draft-a-projects-board-and-chat-share-a-scope](docs/adr/draft-a-projects-board-and-chat-share-a-scope.md),
[ADR-draft-a-project-names-its-repository](docs/adr/draft-a-project-names-its-repository.md)
It keeps its own **Artefacts**, which every **Run** started in it is given by reference in its
Task briefing. Any Actor attaches one; only a human removes one, and anyone restores it
([ADR-draft-a-project-keeps-its-own-artefacts](docs/adr/draft-a-project-keeps-its-own-artefacts.md)).
A Project may name **Shared branches** ([ADR-draft-tasks-merge-into-a-shared-branch](docs/adr/draft-tasks-merge-into-a-shared-branch.md)).

**Backlog** — A **Project**'s open issues: its linked Linear project's, else its repository's
open forge issues, else none. Each is shown beside the **Task** that took it in, if one did.
Reading it takes nothing in; taking an issue in makes or opens its Task.
Each Linear row carries whether its issue is finished, waiting, or not judged, and why
([ADR-draft-a-finished-issue-is-moved-on-the-humans-confirmation](docs/adr/draft-a-finished-issue-is-moved-on-the-humans-confirmation.md)).

**Finished issue** — A **Project**'s open Linear issue whose **Task**'s merge requests, those
not closed unmerged and at least one, are all in production (or, where the repository has no
production environment, in a release tag), with no **Run** of the Task going. Collie proposes
moving it to its team's completed state, and only a human's yes moves it: the operator, or
chat carrying their words. A move can be undone while the issue is still in the state Collie
set. [ADR-draft-a-finished-issue-is-moved-on-the-humans-confirmation](docs/adr/draft-a-finished-issue-is-moved-on-the-humans-confirmation.md)

**Suggested Project** — A derived proposal of a **Project** for a repository under the
**Projects root** that **Unsorted** Tasks work in and no unarchived Project names, carrying
the Linear project their issues share where no Project links it. Unsorted Tasks with no
repository under the Projects root, whose issues share an unlinked Linear project, make a
Linear-only one instead.
Nothing is recorded until it is created or dismissed. A human creates or dismisses it, or an
agent speaking for the human; under the "create them" setting, any agent may, and Collie
creates each one no Project was ever created from or named.
[ADR-draft-a-project-names-its-repository](docs/adr/draft-a-project-names-its-repository.md)

**Unsorted** — The **Tasks** that belong to no **Project**.

**Project description** — What a **Project** is, in the human's words: one markdown text
with its revision, when it was last changed, by whom, and the prefill it came from, if any.
The **Project chat** reads it, and every **Run** started in the Project gets it in its Task
briefing, dated and attributed. It is context with the standing of the human's earlier
words, never **Authority** or a **Go**. Only a human, or a chat on the human's words, writes it; an agent's edit is a Proposal
with one `project_description` action that waits, as **Guidance** does, for a human to accept
it; any Actor may decline it. A write or an accept that names a revision that is no longer
current is refused. It says what the Project is; **Guidance** is
the approved wording for agents; the **Project handover** is the Manager's open commitments
([ADR-draft-a-project-describes-itself](docs/adr/draft-a-project-describes-itself.md)).

**Task context** — The goal, instructions, decisions, evidence and open questions shared
by the operator and agents working on one **Task**. It can exist before the first **Run**
and spans later Runs and agents working in parallel.

**Task spec** — A **Task**'s plan, kept by its host as numbered revisions of one markdown text
and its tickets: written with `task_edit_spec` (by the Task chat while the Task is planned) or
adopted from a Run's **Plan directory**. Its host says whether it is ready to hand over: tickets,
each with acceptance criteria and a repository, and no open question on the Task. `task_start`
starts a Run into the Task from one revision, written out as a plan directory; an agent's
`task_start` waits for a human's yes (ADR-draft-a-task-is-planned-in-its-own-chat).
_Avoid_: "Hand to Collie" as a term; it is Desktop's label for `task_start`.

**Project chat** — The **Flock chat** focused on one **Project**, with its own history and
each turn starting with that Project's **Tasks**. It has the Flock chat's tools.
It stands in for the **Project Manager** only where the Project's host serves none: there it
hears its Project's **News** and speaks first about it, even when nobody has opened it since
Desktop started, since Desktop keeps one for every such unarchived Project and its harness
starts on its first turn. While a Manager is paused, its Project's News goes to the **Flock
chat**, and its Project chat is opened only when the Flock chat asks that Manager a question.
For a Project whose host runs a listening Manager, Desktop keeps no Project chat. Opening that Project brings
its conversation back beside its board.

**Project Manager** — The long-lived agent of one unarchived **Project**: a harness's own
TUI in a core terminal `collie-manager-<project id>` on the host that keeps the Project, in
the Project's folder under that host's state directory, reaching Collie through **Collie
tools**. That host starts it on its first wake or open, wakes it on its Project's **News**
by its **Wake policy**, and ends it when the Project is archived; nothing keeps it alive in
between. Its calls are an agent's carrying its Project, so its Project's Tasks bound it. It
starts work, follows up, heals and answers Run questions on its own; it never archives a
Project, merges into the default branch, releases or stages, and its description edits and
hand-overs wait for a human's yes. It acts within its **Manager grants**, which the host
judges whichever door its act comes through, and writes what it does to its **Manager log**
([ADR-draft-a-project-managers-authority-is-granted-per-project](docs/adr/draft-a-project-managers-authority-is-granted-per-project.md)). Its agent is `manager.agent`, `manager.effort` and
`manager.fallbacks`, overridable per Project. Its state is **Asleep**, **Woken** (with
what woke it), **Working** or **Waiting on you**, derived on the host. It never compacts; it
has a **Rotation** instead. Operators and agents consult it about a Task in the context of
that Project. Where its host serves none, the **Project chat** stands in for it
([ADR-draft-a-project-manager-is-a-long-lived-agent-of-its-project](docs/adr/draft-a-project-manager-is-a-long-lived-agent-of-its-project.md)).
_Avoid_: the Project chat as the Manager where a host serves one.

**Wake policy** — How a **Project Manager**'s host decides to wake it, kept on the Project
record: `routine` `warm` (the default) or `next`, optional quiet hours, and a check-in
`off`, `30m` or `2h`. Urgent **News** (a decision or consequential item, a Run ending
included) wakes it at once, or when its turn ends; routine News only when `warm`, outside
quiet hours, while it is idle and its last turn ended within its dynamic warm cache window
(`0.85 ×` effective cache TTL, or `COLLIE_MANAGER_WARM` when explicitly set). Anything else is
held, and every wake carries everything held. Decided only when the host learns something,
never polled. Pause stops its wakes and sends its Project's News to the **Flock chat**
([ADR-draft-news-wakes-the-project-that-owns-it](docs/adr/draft-news-wakes-the-project-that-owns-it.md)).

**Rotation** — A **Project Manager**'s fresh harness session in place of compaction: at
its turn's end the host ends its terminal and starts a new one, seeded from the **Project
handover** and everything held, recorded with its cause — `size` (context past
`compact_at_tokens`), `fallback`, `usage-returned`, `setting`, `asked` or `started`.
Never on a clock ([ADR-draft-a-project-manager-is-a-long-lived-agent-of-its-project](docs/adr/draft-a-project-manager-is-a-long-lived-agent-of-its-project.md)).
Its seed also carries its **Manager grants** and its newest **Manager log** entries.
_Avoid_: compaction, for a Manager.

**Manager grants** — What a **Project Manager** may do without asking, set by the human per
**Project** on its record: `start` (start work), `follow_up`, `heal`, `answer` (Run
questions), `past_usage` (fall back past its usage limit) and `merge_shared` (give the
**Go** of a merge into a **Shared branch** of its Project), each `own` ("On its own",
the default) or `ask` ("Ask me"). The host refuses a Manager's act whose grant is `ask`
and tells it to raise an **Escalation** with the act as an option; acts outside the six are
not gated. `merge_shared` is judged by the host at each Go rather than when the Manager acts,
since starting a Release Run that waits harms nothing. Locked to the human, and opened by no grant: answering a Go (a question marked
`shipping`) or picking an option marked so, such as `Release` or `Stage` at "What
next?", so merging into the default branch, releasing and staging; picking an option
declared the human's say, such as Release's `Release without a Helle claim` or `Post for
approval`, or answering any question a Stage Run asks; starting a Release or a Stage, whose
start can ship without a further Go (a Merge, a Release that merges alone, is not one: its start is under `start`); and archiving a Project. Anyone may narrow a grant to `ask`; only the
human widens one to `own`, since a Manager that could would authorise itself. A human, or
chat carrying their words, is never bound by them. Not a Run's **Authority**, which is what
Collie may do to one Run without a new request ([ADR-draft-a-project-managers-authority-is-granted-per-project](docs/adr/draft-a-project-managers-authority-is-granted-per-project.md)).
_Avoid_: "authority", for a Manager's.

**Manager log** — What a **Project Manager** did on the human's behalf, kept on its
Project's host: each act it carried out, with the grant that allowed it, its reasoning, its
evidence, its receipt and its **Undo** where one exists, and each **Escalation** it raised
with its options and the human's answer. Its own record-keeping (Task posts, commitments,
follows) is not logged, nor is an act the host refused; a `task_decision` is, since it
records a choice not to act. An entry is the Manager's account of an act already done, not a
**Decision**, which is what a Task waits on a human for ([ADR-draft-a-project-managers-authority-is-granted-per-project](docs/adr/draft-a-project-managers-authority-is-granted-per-project.md)).
_Avoid_: "decision log".

**Undo** — Taking back one **Manager log** entry's act by carrying out the inverse the host
stored with it: stop a Run it started, resume one it stopped, lift or restore a hold, file a
Task back, remove or re-pause a Schedule, unstar or star. Anyone may ask, once per entry; it
runs as whoever asked, under every ordinary check, is recorded on the entry and is told to
the Manager. An act with no inverse, such as an answer or a delivered message, has none. Not
an **Escalation**'s answer, which chooses an act not yet done and is the human's alone ([ADR-draft-a-project-managers-authority-is-granted-per-project](docs/adr/draft-a-project-managers-authority-is-granted-per-project.md)).

**Project handover** — A Project's current record of what its **Project Manager** owes,
what it is waiting for and where to follow up. It survives changes of chat session,
harness and model. It is the Project's commitments, kept by the host that keeps the Project:
each with its Task, its source, the response still outstanding and when it was last checked.
A stale one is rechecked at its source, never closed for its age; a closed one is recorded
on its Task, through the Machine that keeps that Task. What reaches a commitment's Task after
its last check shows as a follow-up until it is recorded on the commitment, once.
Each Project chat turn carries the most relevant open ones, and a **Rotation** seeds the
Manager's new harness session from it.

**Chat harness** — Which native chat Collie opens with, `claude` (the default, on an
existing installation as much as a new one) or `pi`, from `chat_harness` in `config.json`.
It is a launch preference: changing it never stops, replaces or summarises a running
conversation, and never touches the harnesses Runs use. Each harness keeps its own native
history; nothing is carried between them. The **Flock chat**'s harness is Desktop's own
setting, apart from this one.

**News** — What Collie noticed and the conversation has not been told: the approved
triggers only — terminal outcomes, halts, pending Choices, evidence gaps, repeated-failure
obstacles, unresolved drift and a reply a Run posted disputing a reviewer's comment, one
per comment. Written from the Run's own record with no model in the
path, so an unchanged Herd costs nothing; deduplicated by causal key, bounded into one
batch that says what it left out. Each Herd keeps one journal of it, and every
conversation keeps its own receipts on it, recorded by the host: what one conversation
read is still news to another. **Sent** is a transport having accepted it and **read**
is the conversation having taken it — only the second settles an item, and a send nobody
can account for stays `uncertain` for a human rather than being retried. **Superseded**
is an item whose cause no longer holds — a halt resumed, a question answered, a finished
Run whose work has a disposition — settled by the host for every conversation that has
not read it; it drops out of batches, an `uncertain` send of it included, and stays in the
journal. A cause that holds again later is news again.
An item is owned by the **Project** its Run's Task is in when the host answers `news`, or
by none when its Task is in no Project or it has no Run; nothing about the owner is
stored, so a moved Task's News follows it. A **Project chat** hears its Project's items,
the **Flock chat** every item no listening Project chat can take (no Project, an archived
one, or one unknown to that Desktop), and a **Task chat** none; a Herd's Native chat still
hears its whole Herd. An **Escalation** is News too: an urgent `escalation` item owned by
no Project, so the Flock chat hears it and the Manager that raised it does not, superseded
once it is answered ([ADR-draft-a-project-managers-authority-is-granted-per-project](docs/adr/draft-a-project-managers-authority-is-granted-per-project.md)). While Desktop's "speaks first" setting is on, a decision or
consequential item starts a turn at once, and a routine or try-it one only while the
conversation's last turn ended less than 5 minutes ago; otherwise an item goes with the
conversation's next turn
([ADR-draft-news-wakes-the-project-that-owns-it](docs/adr/draft-news-wakes-the-project-that-owns-it.md)).
Where the Project's host runs a listening **Project Manager**, it hears its Project's items
instead of a Project chat, on its **Wake policy**: an item it has not been woken with is
held, and its receipts are the conversation `manager:<project>`'s, settled `read` when
the Dispatcher confirms the wake's turn started. An item from a Run on another Machine is
offered to the host that keeps its Project over the paired link.

**Collie tools** — What a chat may reach, over Collie's own shared operations. Most read — `collie_herd`, `collie_run`, `collie_workspaces`,
`collie_receipts`, `collie_definitions`, `collie_installation`, `collie_report`, `collie_news` — Herd-wide,
and never narrowed by the board's Selection, which is what a human is
looking at rather than what supervision may see; the Selection is told to chat with each
prompt and stands in only where a tool was given no Run.
Three write — `collie_hold`, `collie_do`, `collie_propose` — and every one carries out
what the human asked for, at once, over the same closed action set, the same admission
check and the same executors the CLI and the board use. What Collie wants of its own
accord is a Proposal because of where it came from, never because of who confirms it. Reached over a local MCP server by Claude and a generated
extension by Pi, and by `collie tools call` from a terminal. Desktop's Flock chat takes
the same Toolkit's tools that a host's front door can answer, in-process, each answered by
the host of the Machine it names (`desktop/src/bun/flock-tools.ts`); `collie_run`,
`collie_receipts` and `collie_workspaces` with that Machine's Native chat's own reading.
Native chat's `collie_installation` reads its Machine's Schedules through their shared list shape;
the Flock chat's own `collie_schedules` names each `<machine>:<name>`. Schedule changes are `collie_propose` actions
over the same host operation the CLI uses.
It also has file tools of its own that are not the Toolkit's (five, in every chat), so Native chat's reach is unchanged.

**Redirect notice** — What a per-workspace Collie pane from an older release shows on its
next launch: one line and "Open Collie". No board, no chat.

**Steer** — One free-form request about a named Run. Requested actions execute directly;
questions receive explanations without changes, and a dry run previews actions. A target
is required. Questions about a Herd are Native chat's, and about the whole Flock, Desktop's Flock chat's.

**Review comment** — A human's words about a quoted span of a Run's plan, or a line
range of one file in its diff, written where Desktop's record shows it. A draft held by
Desktop until it is sent, never a Collie record. Sent together to one live agent of the Run they are sent from, a Task's private comments
are one **Delivery**, word for word: not a Steer, because no model reads them first
(ADR-0051). On a merge request's lines, the human
can post one as a forge thread instead, or post one on the Task's Activity
(ADR-draft-a-review-comment-goes-where-the-human-sends-it). A draft comments, suggests a
replacement, or marks the quoted text for deletion. Diff comments go to the Run's live
builder by default; with no live agent on a finished Run whose host offers a Follow-up, they
are not a Delivery: Send back starts its **Follow-up Run** with one `followUp` carrying a
drafted note and the comments word for word. Sending plan comments records the plan as it was, so the Plan view shows what
changed since (ADR-draft-review-comments-go-to-the-builder-or-start-a-follow-up). Not a
finding, which is an agent's.

**Proposal** — A durable, hash-bound set of actions. Explicit requests execute through
this record immediately. Unsolicited background suggestions remain pending.

**Escalation** — A Proposal that names the Task it is about, or only a **Project**, and
waits for the operator: a hard-to-reverse destructive choice with no recoverable backup,
which the Manager or an agent proposes with `collie_propose`'s `escalate`, or a
**Project Manager**'s question
about what its **Manager grants** leave to the human. That question carries two to four
options in a **Choice**'s shape, one the **Recommended solution**, each with the actions
it would carry out, and may name only the Manager's Project when it is about no single
Task. The human answers with an option and optional words; its actions are carried out as
that human, so a picked Release is their Go, and the answer is delivered to the Manager and
recorded in its **Manager log**. It binds its actions and each named
Run's tree as it stood, so a yes after the tree moved applies nothing. It never expires,
puts its Task in **Needs you** once (one naming only a Project counts toward its Manager's
**Waiting on you** instead), and only a human's yes confirms it: the operator, or
chat carrying their words. Its answer is posted on its Task as a decision, when it names
one. A reversible choice is never a destructive one: it is settled with `task_decision`.
A reversible act a Manager's grants leave to the human, such as a hold under `heal: ask`,
is a guided one, because a `task_decision` cannot authorise it. An agent's `task_start` is recorded
the same way, bound to the **Task spec** revision it names: an agent never sends a plan to be
built without a human's yes.

**Guidance** — An instruction the operator approved for a **Project**, in the words they
approved. It starts as a Proposal with one `guidance` action, made with `collie_propose`:
its wording, its rationale and the Task it came out of. Only a human answers it, never an
agent: accept it, accept it in their own words, which replace what was proposed, or reject
it. It never expires, and its answer is the one recorded, so a competing acceptance cannot
replace the chosen wording. An archived Project's guidance and pending proposals stay
listed. A Task comment alone never makes guidance.

**Actor** — Who asked for an operation: the front door its channel declared (`board`,
`desktop`, `cli-tty`, `cli`, `chat`, `agent`, …) and the request id. The host records it in the Run's audit
trail with every start, answer, hold, stop, resume, offer invoked, grant, steer,
disposition and follow-up. `board`, `desktop` and
`cli-tty` are a human; `cli-tty` needs a terminal outside any agent's pane. A channel
reached through `collie bridge` is the front door it was started as, and `desktop` adds
where it came from: the computer it named and the SSH client the bridge saw. Every front
door's Actor names `from.machine` where the channel came from a **Peer**, stamped by the
host that authenticated the link and never by a caller, and a host's own call to a peer is
the `host` front door, which is never a human. What Collie does on its own by a setting, such
as creating a **Suggested Project**, is the `collie` front door, which no channel can declare. An `agent` is never a human either;
its `from.run` and `from.agent` name the launch or the registered pane. A chat's
`collie_do` also names its conversation and carries the human's message from that turn,
with the names of the **Attachments** it carried, attached by the tool host and never by
the model. A Run a **Schedule** starts is the host's own doing, recorded as `schedule` with
the Schedule's name and the occurrence it was for; it is not a human.

**Confirmation** — A command naming a Proposal's id **and** its content hash. A yes to a
summary is not consent to a payload nobody read. Anyone may give one — a human at a
terminal or on the board, or chat through `collie_do` — and who did is recorded: a human
is derived by the front door, never claimed by a caller; native chat's bridge is `chat`,
stamped by the entrypoint that serves Collie tools, because it runs inside a harness's pane
and the CLI would otherwise read its terminal as a person. Attribution is audit, never a
gate, except for an **Escalation** or **Guidance**, which no agent can approve for the operator. No action
kind confirms anything, so a Proposal can never contain its own.

**Collaboration Thread** — One question between agents, or between an agent and the human, that the Task's owner host keeps in `host.db` (`collie_threads`, `collie_thread_messages`) until it is answered. Opened with `collie_ask` to a logical target — `task`, `pm`, `human` — or a same-Project peer `run:<id>`; answered with `collie_reply`, which may record a **Decision** or a **Task spec** revision in the same write; handed up the **Authority ladder** with `collie_escalate`; told without waiting with `collie_notify`; read from a `lastSeq` with `collie_threads`. The asker waits inline for up to two minutes, then its step is `waiting_on_thread`, which pauses its Output reminder and idle clock until the reply wakes it with a **Delivery**. A Thread holds at most 6 turns and 2 hops. It is how an agent asks: a `deliver` steers a Run and is the human's, a chat's and the Project Manager's, and no agent types into a Task chat ([ADR-draft-agents-collaborate-on-threads](docs/adr/draft-agents-collaborate-on-threads.md)).

**Authority ladder** — Who answers a **Collaboration Thread** when its owner cannot: `task` (the Task chat, else a live planner in the asker's lineage, else a closed Task chat resumed), then `pm` (the **Project Manager**, woken at once unless `paused`), then `human` (a **Decision** linked to the Thread). A Task in no Project skips `pm`. A recipient that goes idle owning an unanswered Thread is reminded once; idle again, the Thread climbs one rung, and a peer's times out back to its asker. Locked grants (`merge_default`, `release`, `stage`) are only ever the human's.

**Helper** — A lightweight child Run `collie_delegate` starts inside the caller's Task, on a **Collaboration Thread** with its parent: `read-only` by default, in a detached worktree seeded with the caller's uncommitted changes, or `isolated-worktree` for edits. It runs on the `short` **Cache TTL**, reports with `collie_reply` or its Output, and closes once it has reported or its parent settles. A Task runs at most 4 at once, nested at most 2 deep.

**Cache TTL** — How long a harness keeps an agent's prompt cache warm: `long` (1 hour) for the Project Manager, Task chats and Runs, `short` (5 minutes) for **Helpers**, by the `cache_ttl` setting, applied at launch to Claude, Pi and OpenCode and never over an operator's own setting. An agent's effective TTL is what its usage telemetry observed, else what was configured, else 5 minutes; warm batching and resuming a closed Task chat use 0.85 of it.

**Delivery** — One message to one live agent incarnation, with states `queued` (a boundary
delivery an older Collie held for the agent's next prompt), `reserved`, `deferred` (core answered that the
pane cannot take it yet, so it is tried again under the same id), `submitted` (sent),
`acknowledged` (the agent took a turn after it) and the terminal `failed` and `superseded`;
`unknown` blocks the same work until a human settles it. They are separate because they are
separate facts, and whether the work then went where it was told is the drift judgement's.
A `deliver` with no mode is `now`. One that names no agent reaches **the agent at work**:
the agent whose step is active, else the Run's builder (its implementer); `to` names a role
— `builder`, `reviewer`, `planner`, or any role a launch records — or an agent instead, and
one that reaches nobody is refused with the Run's agents and their roles.
A Delivery from an agent carries its sender line before the unchanged words: its agent,
Run and Machine, and the tool and CLI address to answer. One carrying a human's words says
so on that line: the human, the door and the time; chat's names the human's own message
from that turn. Collie's own step messages and repairs carry none. A Delivery whose typed
form would pass three lines or 700 characters keeps its words as a file in the Run and
types only a short sender line and where the file is, because Claude Code shows longer typed
text to its model as pasted content (ADR-draft-what-a-run-authorises-reaches-auto-mode).

**Clearance** — What one step's agent is told, in its own turn, that it may do. Each entry
is a sentence naming one action and its target (push this branch, merge this merge request,
play this stage job), composed by the Workflow from facts Collie holds and never from an
Output. Collie types it after the step's pointer, so a harness reviewing the agent's calls
reads it as the user's request for exactly that. Not a permission rule, which would skip
that review. Not **Authority**, which is what Collie may do to a Run.

**Dispatcher** — The only code that sends text to an agent. Holds that agent's ledger
across the compaction decision, the composition and the send.

**Incarnation** — An agent as one live process, identified by its core terminal's address
and marked as core's. A name is inherited by whatever takes the role next and does not
identify a process. A registry entry without an incarnation, or an old Herdr incarnation
without the core marker, stays readable but is never a delivery target or automatically
recovered. Where a Harness's
work runs outside its pane — Codex's, in the App Server Collie starts for that one agent —
the incarnation is the pane's process and that server, with every thread loaded on it,
until the server is **Quiet**. That server is also where a Codex agent's question is read
from: its question tool never shows the agent as blocked. When core loses an incarnation of a
Run still running — its holder lost, `hc server stop`, a reboot — the host starts the next
one: a fresh terminal under the same name, in the same checkout, resuming the harness
session recorded at launch. An incarnation Collie ended is never started again.

A managed server can exit while its terminal remains listed. That terminal's status
does not prove the worker alive. Replacement still requires the recorded ownership
and Quiet checks, and never repeats a completed Step.

**Drift** — A recorded evidence–Intent mismatch. `rule` drift Collie establishes itself;
`semantic` drift is judged against bounded actual evidence. Nothing passes on an absence.

**Correction** — A Delivery caused by Drift, counted against Authority. `correction_submitted`
on send, never `corrected`: sending text is not the work changing.

**Manual override** — An incarnation that received input Collie did not send. Automatic
corrections to it stop until an explicit `run clear-override`; nothing times it back on.

**Forge** — The service that hosts a repository and its **Merge requests**: GitLab or GitHub. A checkout's forge comes from the host of its `origin` remote, or of `upstream` where `origin` names none. `github.com` is GitHub. The Flock's `gitlab_host`, or any host whose name contains `gitlab`, is GitLab. Any other host has no forge, and a step that needs one says so. Collie reaches a forge only through that forge's adapter: `glab` for GitLab, `gh` for GitHub. The adapter also writes the commands an agent is told to run, so no prompt names a CLI of its own ([ADR-0050](docs/adr/0050-a-merge-request-is-its-forges.md)).

**Merge request** — A proposed change to one branch of a repository, on its **Forge**: usually the default branch, or a **Shared branch**, or a **Stacked** Change's blocker's branch. Collie's word covers a GitHub pull request too. A human is shown the forge's own word and name: merge request `group/app!42` on GitLab, pull request `owner/repo#30` on GitHub. A Run reviews one as the target `mr:<host>/<group>/<project>!<iid>` or `mr:github.com/<owner>/<repo>#<number>`. Collie reads for itself whether a merge request merged, closed, deployed or merges itself once green; none of these is taken from an agent's Output.

**MR id** — A merge request's one identity, made of its host, project path and number in lower case: `gitlab.cego.dk/spilnu/app!42`, `github.com/cego/collie#300`. Every comparison of two merge requests goes through it: joining a Task, the merge watch and what it keeps, landing, cleanup and Dispositions. A legacy bare `mr:42`, or a hostless Disposition ref such as `app!42`, is resolved against the Run's checkout when it is read. One whose project cannot be told has none, and is never matched to another. A human is still shown the forge's own word and name ([ADR-draft-a-tasks-merge-requests-are-its-waves-changes](docs/adr/draft-a-tasks-merge-requests-are-its-waves-changes.md)).

**Disposition** — What became of a Run's work, which is not how its execution ended. Recorded by a human beside the Run's status and never over it — `merged`, `abandoned` or `superseded`, with the merge request, commit or Run that backs it up. A Run that failed still failed; its disposition says whether the work landed anyway. A Disposition is the Run's, not its Task's: it settles what that Run carries as **Landed** says, and `superseded` only hands the Run's obligation on — to the successor it names, so a successor in the same Task leaves that Task owing the same merge request. The successor a Run's latest `superseded` line names lists that Run as one it "takes over from", when both are Runs of the same Task; a later Disposition on the Run replaces the link ([ADR-draft-a-run-records-what-it-did-to-each-merge-request](docs/adr/draft-a-run-records-what-it-did-to-each-merge-request.md)). Append-only, so a correction keeps what was believed before. Nothing to do with **Delivery**, which is one message to one agent.

**Push** — A Run's relation to a merge request it pushed to, with the heads it pushed, oldest first. Recorded as it happens: each successful publish, push-only too, appends the branch's **MR id** (or none yet), the branch, the head, the time and whether it opened the merge request to the Run's own journal, and records the Run on that merge request in the host's one index of Runs and merge requests. Which Runs pushed to a merge request is read from that index, and the journal is only each push's history. A publish onto an existing merge request is a push, not an open. What a Run did to a merge request is read from that journal as `opened`, `pushed` or `none` (given it, pushed nothing). Only a Run with no journal line at all falls back: it reads `opened` where its own merge-request record names the merge request, as before, and otherwise `not-recorded` when it was admitted before its host kept the journal. A Run with any journal line reads from its lines alone. Pushes decide nothing about what a Task owes, which Runs Oversight judges together, or which Task a new Run joins: **Landed** reads the merge requests its Runs carry, as before ([ADR-draft-a-run-records-what-it-did-to-each-merge-request](docs/adr/draft-a-run-records-what-it-did-to-each-merge-request.md)).

**Take over** — A **Follow-up Run** that continues a Run's own work in its directory, on its branch and merge request, then supersedes it: the new Run is started and `superseded` is recorded on the old one naming it. The host marks such an offer by an input it binds to the `run-dir` source, the offering Run's directory, never by a Workflow's name. Marking stays a human's choice, which an agent may take when asked ([ADR-draft-a-run-records-what-it-did-to-each-merge-request](docs/adr/draft-a-run-records-what-it-did-to-each-merge-request.md)).

**Verification** — An independently collected command result bound to the tree it ran on,
before and after. A tree is its content: committing exactly the bytes a Verification ran on
leaves it on the same tree, and changing any of them does not. A result whose snapshots
differ is `unstable`, never `pass`, and names the paths that moved, each classed tracked,
untracked or lockfile. While Collie collects one itself on a checkout, deliveries to the
Run's agents working there are held until it ends. One run **isolated** (`--isolated`, or
`isolated: true` on a Check) runs in a detached checkout of the tree it starts on, after an
optional recorded `prepare`, so edits in the Worktree cannot move it. Its record still
proves that start tree, and a failed `prepare` records it failed at stage `prepare`. One recorded with `--expect fail` reproduces a failure
and is never a pass: on the current tree it proves no Check, and on an earlier tree it is
history, so the Check still owes a pass on the final tree. An agent's statement about tests
is a **claim**, and is shown as one.

**Measurement** — The host's comparison of a base tree and a candidate tree on one Machine.
It is a Run's declared benchmark commands, sampled alternately on each tree for a fixed
budget, with every raw sample, command, tree, environment and Machine load kept. It ends in
a verdict per metric: `gain`, `no-change`, `regression` or `inconclusive`. An agent's
timings are a **claim**; only a Measurement proves a `performance` outcome
(ADR-draft-a-performance-gain-is-proved-by-the-hosts-measurement).

**Card** — Collie's record of one slice of work: what was asked for, what changed,
what backs it, and what nobody checked. Its **readiness** — `claimed`, `inspect-ready`,
`verified` — says how far the evidence goes and no further.

**Significance** — Whether a Card or a **News** item is worth interrupting a human for,
decided by rules over facts: `decision` > `consequential` > `try-it` > `routine`. A
narrative never raises it.

**Hold** — A Run under a hold starts no new work until a human releases it. It takes effect at the Run's next boundary, so what is already running finishes. Nothing lifts a hold at a time. A hold never touches a running turn; **Stop** does.

**Stop** — Ending a Run's work now, and its children's. Each live agent is stopped where
its work runs, and only then is its pane closed. An agent that does not become **Quiet** is
named in what the stop reports, its pane is left open, and nothing takes its work until it
is (ADR-0059).

**Quiet** — An incarnation that can no longer change anything. Every turn it was running
has ended, as read back from the harness. The process that ran them is gone, and nothing it
started is still running. `submitted` (an interrupt was sent) and `acknowledged` (the
harness accepted it) are not Quiet. Only Quiet counts as stopped. For a harness whose work
runs in its pane (Claude, Pi, OpenCode), Quiet is no process of the pane's session left
once the pane has closed; one left past a short grace gets one SIGTERM. Where no process of
the pane can be named, as for an agent started before Collie recorded one, its end says
Quiet was not confirmed and the close stands as the stop.

**Conversation** — Scoped to one Herd (Native chat, in its Home) or to the Flock (the
**Flock chat**, in Desktop). For a Herd, also the durable journal of human and Collie turns, plus the turns
the board starts (`event`) when something meaningful changes — recorded as the board's, never
as the human's. Redacted for credential-shaped values, bounded to 500 turns and 30 days, and
never a worker transcript. What is said in one ends with it; the **Standing direction** is the
human's text that outlives it.

**Follow-up Run** — A child Run started from a finished one to act on its outcome, reusing
its worktree under guards. It is how new steps start: a Workflow of its own, with its own
Intent and evidence. Telling a finished Run's live agent something is steering, not a
follow-up (see **Reopened**, ADR-0041).

**Offer** — Something a finished Run's Workflow declares it can start next, such as
`Release`, `Stage` or a Follow-up Run. Each offer is decided again from the Run's facts when
it is listed and when it is invoked (ADR-0025). It is invoked on the Run whose work it is
about, which for a merge request is the Run that carries that merge request. An offer that
cannot be made is listed with its reason, for example:

- a Run doing the same work is still going: one it started from the same Run, or one of the
  same Workflow started with the same merge request, whichever Run carries it;
- the forge reads its merge request merged;
- a connection it needs is unusable.

It is never hidden (ADR-draft-an-offer-is-made-on-the-run-that-owns-its-work-and-not-twice).

**Intent** — A Run's goal, the Constraints its work must respect, and the Authority delegated to Collie over it. Versioned; v1 is written at start from the workspace's defaults, the work source's own text and what was named at launch, and amended by an explicit request, and, in a Run on a worktree of its own, by its own `plan/SPEC.md` as its constraints change (ADR-0036). Everything Collie says about drift is a comparison against it; what imported Runs recorded stays readable.

**Constraint** — One thing a Run's work must respect. `kind: rule` is checked by Collie itself; `kind: semantic` is judged. `severity: block | warn`. Its `source` says where it came from — `human`, `workspace-default`, `parent` or `plan` — and a `plan` entry carries the file, heading and line it was read from. A `plan` constraint narrows the goal it was cut from: the goal is what was asked, never evidence of drift against it, and a judgement reads the work (ADR-0036, amended 2026-10-19). Text is evidence: no Constraint, wherever it came from, grants Authority.

**Authority** — What Collie may do to a Run without a new request: correct drift, send at a work boundary or interrupt, stop the Run, and how many corrections a constraint gets. Per Run, correcting drift at a work boundary is on by default; every other grant is off and is set by an explicit command or request. No grant is ever inferred from repository content or worker output. Model-call usage is recorded per Run and per Herd but is not an Authority: it is data, and never a quota that blocks work.

**Run** — One execution of a Workflow: its Inputs, its operations' Outputs and its status, kept as an audit trail. The host holds it. A restart or a resume re-enters the Workflow's current code and reuses every Activity already done, so finished work is not done again and a pending question is still pending; a Run whose code has since changed shape has no such promise, and one whose module is missing waits, naming the file. Nothing the previous engine recorded is carried over (ADR-0027). Its **slug** — `<workflow>-<what it is named after>` — names its agents, its tab and its row on the board, and for a mutating Run it is named after the task half of the Worktree's branch — the branch without the login it is namespaced under — so two Runs on different work can never read as the same row.

**Run model** — What a host holds in memory of each Run it serves: the Run's view and its disk and database inputs, indexed by Task, parent, requester and plan. Internally, dirtying is per `(Run, topic)` (each journal, facts, controls, artefacts, narratives, launches, decisions, and run row carries its own revision counter alongside the wildcard revision for external or full-Run invalidation), and append-only journals read incremental `seq > lastSeq` deltas rather than replaying from `seq = 0`. Externally, each Run still exposes one monotonic **Run revision** so **Kept record** and the `door` thread behave identically. The board is derived from the model rather than from a fresh read of every Run. Never persisted: a host start fills it from disk and `host.db`. `run_model: false` turns it off (ADR-draft-a-runs-record-is-read-from-its-hosts-run-model, ADR-draft-run-model-dirties-by-topic-and-reads-deltas).

**Run revision** — Where a Run is in its host's changes, not a commit: the host's epoch (its installation id and that host start's id) and the number its latest change took from one sequence. It only grows within an epoch; a restarted host has another epoch. A Task's revision is the highest of its Runs'.

**Kept record** — A Run's record a front door keeps after showing it, held with the epoch and revision it was shown at. It is resumed by sending both to the host, which answers that it is unchanged or sends it anew; until then, or while its Machine is unreachable, it is shown as kept, with its `as of` time and its actions disabled, never as current.

**Task** — One piece of work a human is doing, and the Runs it takes: a plan, the
implementation it chains into, the review of that, the release of its merge request.
Recorded on every Run at creation and inherited by chains, follow-ups and resumes, so
membership is a fact rather than a reading of a label — two Tasks may share a project
prefix, and a Task renamed by hand keeps its membership. A Task's **work** is what its
Runs worked on: each branch one was placed on, other than the default branch, and each
merge request one opened or was given — read from their records, never from the checkout
the Task was rooted at. A Run started fresh is a new Task, unless it is about that work —
the merge request its diff target names is one of a Task's, whatever state that Task is
in, or the branch it is placed on or its diff target names is one of a Task's, archived
or not — and then it is the Task's that had it first, which is Live again. A Task is Collie's record and a `task` label on its agents' terminals:
naming or renaming it writes only the record. Joining is membership, not **Lineage**: a Run that joins has no parent. Anything
else joins a Task only by an explicit **Continue task**. A child Run is its parent's
Task's, unless it was started as work of its own (`ownTask`): then it is placed as a fresh
start is, and is still its parent's child (ADR-draft-a-tasks-work-is-what-its-runs-worked-on).

**Task workspace** — A historical Herdr workspace id that older Task records may retain.
Collie creates, focuses and closes no external workspace. An hour after a Task is
**Finished**, Cleanup may remove the checkouts it made. A Task's label is inferred at creation —
`<Project or theme> | <what this work is>` — and is display only: it never decides
membership, and a label a human changed is never overwritten. File and branch isolation
belong to the Worktree.

**TaskView** — One Task as the board draws it: name, project, state, a glyph per Run, one
plain sentence about what is happening, its age, drift, hold, pending **Decision**, agents,
children, branch, merge request and disposition. Built by one function from the Runs the
host reports, the live agents and what each Run left in its directory, so the Home's cards, `collie board` and
`collie --json board` are the same model rather than three readings of it. A Run belonging
to no Task is a TaskView of its own. It carries its **Phase** and whether it **needs you**,
both optional so an older Desktop reads it unchanged.

**Phase** — Where a Task is in the loop, and its column on Desktop's board: **Planning**,
**Building**, **Review & test** or **Done**. Derived once by the host from facts it has, in this order: Done
is **Finished**, merge request or not; otherwise Planning is a Task with no branch and no merge request that is queued (whatever its section), has a
plan ready or whose leading Run's Outcome is `plan`; Review & test is a Task with a branch or
merge request that is not **Working**; Building is the rest. Not a section: the sections
are what Collie wants of you, the phase is where the work is
([ADR-draft-the-board-is-the-loop](docs/adr/draft-the-board-is-the-loop.md)).

**Needs you** — The host marks a Task in either the Needs you or **Ready to ship**
section when the human has a next action. Desktop shows the mark on the card and
counts the Task once in its Phase and Project. The filter keeps both kinds in view.
`collie board` lists the two sections separately.

**Decision** — What a Task is waiting on a human for, and one of the things that put
it in **Needs you**: a **question** a Run asked, or a **Proposal** Collie made (an
**Escalation** among them, which waits on a queued Task too). A question
is the Workflow's, asked with `ask`, or one a Run's agent asked with its harness's own
question tool, which Collie puts on the Run and whose answer it delivers to that agent. A
Codex agent's is read from the App Server Collie runs it through. A pi agent's harness has
none, so it asks with the one Collie gives it. While one is open,
Collie's own prompts to that agent wait. Any of a
Task's Runs can be waiting on one, a fan-out's Change runs included, and each is answered on
the Run that asked. Both are answered on the card, from the CLI or from chat, and survive
the board closing. A Run's **Checks** are never one: nobody approves them (ADR-0055).
A question with options offers solutions, the **Recommended solution** first, and its
**Steering entry** last. A human's message to one of the Run's agents, that entry's among them,
supersedes its open questions, which are then no Decision until asked again (**Superseded question**).

**Superseded question** — A Run's question that a human's own message to one of its agents
set aside while it was open: from the board, Desktop, a question's **Steering entry**, a
terminal's `collie run steer` or `deliver`, chat relaying the human's words, or typing in a
Claude pane. Collie's own
Deliveries and another agent's never supersede. It is a state of its own, never an answer:
it picks no option and grants nothing. While the agent works on the message it is no
Decision, and an answer to it is refused, except from an agent the human messaged. A
Workflow's question is asked again under a new name, with the same prompt and options, once
every messaged agent's work ends, if nobody answered it and the Workflow still waits on it. An agent's own
question is closed instead, and the agent asks again if it still needs to
(ADR-draft-a-humans-message-supersedes-a-runs-open-question).

**Stalled** — A Task that **needs you** in a pane. Core reports a `blocked` agent at a
harness dialog Collie cannot put on the Run, or a Run parks because its agent's pane
would not take a prompt. The card names the pane to open.

**Park cause** — Why a Run parked, from one closed list: what the host may do about it.
A cause either asks the Run's own agent something, or rechecks the fact it parked on, or
needs you and says why. An unclassified park is `unknown`, never a guess. A park's identity is
derived from the Run, its cause and the evidence that cause is about, so parking again on the
same evidence after a restart, resume or hand-over is the same park. `delivery-unsettled` is a
reminder held behind an earlier delivery nobody can settle; it rechecks and never heals.
`predecessor-not-quiet` is an agent that had to stop before another took its work, and was not
**Quiet** within the stop's wait: it rechecks that nothing it left is still running, and never
starts a Heal. `hand-over-stale` is a **Hand-over** whose checkout moved again after it was
rebuilt: it rechecks that the head and plan revision hold still between two readings, and never
starts a Heal. `remote-unavailable` is a fetch of the default branch that origin refused while
integrating: it rechecks that origin lists that branch again, since the forge's API can answer
while git over SSH is refused. `no-progress` is a **Slice** stopped by **No progress**: it needs you and never
starts a Heal. `agent-not-ready` is a step or repair delivery core kept refusing as still
starting past its patience window: it rechecks that core lists its agents, the resume sends the
same delivery again, and it never starts a Heal. `relaunch-refused` is an agent that core lost and
that exited within seconds of each of its last three consecutive starts again: it is not started
again, it needs you and never starts a Heal, and a resume starts it once more with a fresh count. Counted per cause in `collie run report` (ADR-draft-a-run-recovers-where-it-parks).

**Recovery** — What the host does about a park, without being asked: an **Output reminder**
to an agent whose turn ended without writing its Output, and a resume once a recheck shows the
cause has cleared. Bounded per Run and cause, recorded with its outcome, and proved only by the
fact the park waited for, never by inactivity or an acknowledgement. It never answers a
**Decision**, lifts a **Hold**, undoes a **Stop** or passes a gate.

**Heal** — A Run the host starts for a park its **Recovery** could not clear, before the park
needs you: its agent may only message the parked Run's own agents and resume it. Judged by
the parked Run's facts, never its Output, and it always records a finding for everyone who
runs Collie. One per park's identity, and another only when the last said its diagnosis is
incomplete; three per Run, one at a time per Machine; never for a Run with a
**Decision**, **Hold** or **Stop**, for a Heal, or for a Run built in **Slices**, as every
implement Run is (ADR-draft-a-run-recovers-where-it-parks).

**Wait** — What holds a Run up at a moment: a **Decision** on it, **Stalled**, a **Hold**,
**Short of memory**, **Short of disk**, **Waiting for CPU**, a slot under the **Check cap**, or something it awaits that ends by itself. A Check Collie runs for it
is shown the same way. A Run can have several at once, and each front door says the one it
ranks first.

**Watch** — A Run waiting, with no agent and no forge read of its own, until its merge
request changes in a way that matters: a new head that has stood 5 minutes since the merge
watch read it, a comment that
is not Collie's, or the head's pipeline ending; a running pipeline is waited for 30 minutes
at most. Merged or closed ends it. The merge watch judges it only when it reads that merge
request, and wakes the Run; a round that does not read it only delivers a wake already decided. Its card waits on the author, which is never overdue. A
question asked while watching shares the Watch's name, and a wake withdraws it.

**Follow-through** — A `review` of a merge request that, with `review.follow_through` on,
follows it until it merges or closes: one Run per merge request and forge login, a signed
note per round whose findings changed, a **Watch** between rounds, and a **Decision** to
approve the reviewed head as the one thing it asks.

With the setting on, a GitLab review request starts it automatically, except on the login's
own merge request. Automatic and manual starts share the same Run.

**Working** — A Task something is actually doing: a Run the host holds that has not
settled, or a **Reopened** Run whose agent core reports working. A Run whose question a
human's message superseded is Working while its agent works on that message. The board's fourth
section, under Waiting on you.

**Waiting on you** — A Task whose work has ended without **landing**, and which nobody has
asked you about: an implement Run that succeeded and whose merge request is open, a plan
that is ready to implement, a Run that failed or was stopped with a branch or merge
request behind it and has neither been resumed nor disposed of. It stays here while it owes
anything, whatever Dispositions its earlier Runs carry and however it was finished: Finish
ends a Run, not a Task's delivery. Its sentence names the merge request still owed and what
it lacks — approval, checks at its head, a conflict, or `closed without merging`. The board's third
section, below Ready to ship and above Working. Work whose shipping gates hold belongs
in **Ready to ship**. Not a **Decision**: a Decision is Collie asking; this is work in your hands that
has not been mentioned. A Run that ended with nothing to file — no branch, no merge
request, no plan, no question — has **Landed** and is not waiting on anyone.

**Ready to ship** — The board's second section, below Needs you and above Waiting on you,
Working and Finished. Only the human's shipping Go remains, so the Task **needs you**.
The card names **Merge**,
**Stage** or **Deploy**. Merge invokes the existing Release offer or answers a declared Go.
A declared Go enters only while its action's gates hold at its head or tag; a failed gate
keeps it in Needs you. The host derives this once for Desktop, the CLI and chat.
Entering the section raises no notification.

**Ready to release** — The Merge gate: the forge would merge the merge request now:
its leading Run succeeded; the merge request is open and not a draft; every check approved
for the Run passed at its head; the forge's pipeline at that head passed, or there is none;
no blocking review finding is unresolved; and the forge says it can merge. It is one fact,
computed once in the board model, that the board, `collie run show`, `collie run wait
--until ready` and chat all read, with each missing fact named and marked as one that may
still come by itself (CI running, the forge still working it out) or one only a human can
move. Every forge fact must be read at the current head within two merge-watch rounds.
A stale, unknown or unreadable fact is missing and marked settling. A moved head or a
failed gate revokes readiness. An open merge
request that is not ready is still Waiting on you, and its card says what is missing. A
Task with several merge requests judges each at its own head, and is Ready to release when
any one of them is.

**Reopened** — A finished Run one of whose agents was sent a steer Delivery after the Run
finished. Not a status: the Run still reads `succeeded`, `failed` or `stopped`, because
that is how its steps ended. Derived from the delivery ledger and core's agent state, so
nothing records it. Its card is in Working while that agent works and in Needs you while
it is blocked, then stands on its own facts again. Steering reaches a finished Run's
agents for as long as one is alive; a gone pane is the Follow-up Run's job (ADR-0041).
A Run can be Reopened until **Cleanup** closes its idle agents, or a Stop ends them.

**Landed** — What a Task's work has done once everything it owes is settled and none of its
Runs is still going. A Task owes each merge request its Runs carry, and a branch with none.
A merge request is settled when its forge reads it merged; when `abandoned` is recorded on a
Run carrying it or on the Task's leading Run; when `merged` is recorded for it and its
forge has not read it open since; or when
`superseded` is recorded on it while its forge reads it closed, or on every Run of the Task
carrying it with a ref naming a Run of another Task, which is then the one responsible.
That Run is the one responsible where the two are the same work: the merge request both
carry, a merge request it carries where this Run records none of its own, or, where it
carries none, the branch and project both share. A
`superseded` naming a successor in the same Task, or no Run, settles nothing while the merge
request is open; reopened, a closed one is owed again. A merge request merged into a
**Shared branch** is settled like any merged one, and its Task is **Merged in**
([ADR-draft-tasks-merge-into-a-shared-branch](docs/adr/draft-tasks-merge-into-a-shared-branch.md)). A plan is settled by any Disposition,
and work that ended with nothing anyone could file — no branch, no merge request, no plan, no
question — has nothing to settle. The board, History, the **Merge watch**, chat and Desktop
read this one derivation ([ADR-draft-a-task-lands-when-what-it-owes-is-settled](docs/adr/draft-a-task-lands-when-what-it-owes-is-settled.md)). A Task whose work has landed
is **Finished**, the board's last section, as long as none of its Runs is still going,
asking or stalled and none of its agents is working. Finished is what **Cleanup** waits
for before it closes anything of a Task, and a checkout any Task still owes something on
is kept whatever a Run's line says. Only a landed Task is ever **Archived**, by its age or by
hand; one that still owes a merge request stays on the board however old it is.

**Host** — The one process that holds a Machine's Runs and answers every front door on it. As proposed, it does work only when a front door asks or a fact it is told of moves, and publishes what changed; only its syncers keep a clock, for an outside world that cannot tell it (ADR-draft-the-host-works-only-when-asked-or-told). CLI, board and chat all reach it over the same local RPC, and closing any of them leaves its work running. It owns the directory under `host.lock`, keeps its Runs in SQLite until **Cleanup** forgets them, and on restart hands every accepted Run back to the engine, so completed work is reused rather than repeated. A check it runs ends with it, unless a build at least its own replaces it and the host that starts adopts it; a newer build does that whatever installation it is from, while at the host's own build only a client of its own installation does, and a check the host does not supervise, such as a measurement's, still ends. Whatever stops a host ends its checks' processes first: a stop signal, a lost lock or directory, and a crash. Only such a replacement hands them over before its lock goes, and only the host of the build the handover names adopts each one. A host that starts ends any check a previous host left running before it hands Runs back, so the check runs once more and never twice at once (ADR-draft-a-check-ends-with-the-host-that-runs-it). A client older than the host is refused, naming the build the host runs and, when the host does not answer, the one it recorded, and never restarts it — as is one whose build it cannot name, since a successor takes the lock before it records its build; a newer one of the same installation replaces it. `HostRpcs` is for a client of the host's own build (ADR-0015); `FrontDoorRpcs` serves any build (ADR-0038).

**Live Task** — Proposed (ADR-draft-the-host-works-only-when-asked-or-told): a Task that is not archived: every Task on the board, in any section. The host holds its Runs and keeps its card current. Not a section: Needs you, Waiting on you, Working and Finished are all Live.

**Archived** — Proposed (ADR-draft-the-host-works-only-when-asked-or-told, ADR-draft-a-done-task-is-archived-by-hand-or-by-its-age): what a Task becomes once it has been Finished for `board.done_days` (a day unless set) and is not Unseen, or once someone archives it by hand while it is Finished. Recorded once, with its **Ending**, and never derived again. Restoring it, a steer to one of its agents, a resume, a Follow-up, or a new Run on its branch or merge request makes it Live again, and so does one of its Runs asking a question, raising a proposal or escalation, or starting work again (launching an agent, entering a step, starting a check, or an agent turning working or blocked), or its merge request seen reopened by a read someone asked for, such as opening its detail; the forge is never polled about it while it is archived. A Run's agent cannot archive a Task or a Project. Not Cleanup, which closes a Task's agents and worktrees once it is Finished, and not Landed.

**Ending** — Proposed (ADR-draft-a-done-task-is-archived-by-hand-or-by-its-age): how an archived Task ended, recorded once when it is archived: `released`, `merged`, `superseded`, `abandoned`, `stopped` or `finished`. It is the Task's, read from its last card. A Run's **Disposition** is one of the facts it is read from. A Task archived before Endings were recorded has none. _Avoid_: outcome, which is what a Run proves.

**History** — Proposed (ADR-draft-the-host-works-only-when-asked-or-told): the Runs of archived Tasks. Kept a year, read on request, and never held, swept or derived by the host.

**Moved fact** — Proposed (ADR-draft-a-moved-fact-costs-the-same-at-any-number-of-live-runs): A fact the host is told of that names the Runs, agents or Tasks it moved: a delivery queued, an agent's state change or turn, a harness hook's notice, a decision closed. A pass that a moved fact starts visits only what the fact names. _Avoid_: change, event.

**Merge watch** — The host's forge syncer: its round asks each merge request's own forge what
became of it, every minute for one on a card and every 5 minutes for the rest, and at once
after a Run publishes it, and records `merged` as that forge's word when it merged. What it
reads is the only forge answer a card or a listing's offers see; taking an offer asks again
(ADR-draft-the-board-is-a-projection-of-facts-the-host-syncs). It asks about every merge
request a Live Task owes, whatever its section, age or the Dispositions of its Runs, follows a
merged one to production, and keeps asking about a closed one in case it is reopened. Only a
merge request settled by `abandoned` is not asked about, unless a Run's own Watch is still
watching it. A round reads the merge requests a Watch is watching first, and judges each
Watch as soon as its answer is in, not once the round's other reads are done. Each answer it keeps carries the time it was read and the head it was read at,
across a host restart, and an answer of open read after a recorded `merged` outranks it: the
merge request is owed again, and no record is rewritten. An answer with no read time, as an
earlier host wrote them, counts as never asked until the next round asks it. A forge that
cannot be read leaves every stored answer and its read time as it was, so it settles nothing
and unsettles nothing. A card says when the forge last answered once that is more than two
rounds old, and says when its last ask failed.

**Unseen** — A **Finished** Task's leading Run that ended by itself with something to
report and that nobody has opened or acknowledged yet. The Run's host records **seen** once
for the whole Flock. Opening the Run's record or acknowledging it records it, and reading
the Run does not. An unseen card stays Finished but is drawn ahead of the seen ones, marked
unseen, until it is seen; Desktop folds a run of repeats into one unseen line
(ADR-draft-a-finished-run-is-seen-once-for-the-flock).

**Held** — A Task whose Runs are under a **Hold**, drawn as a `⏸` line under its sentence
and lifted by a human.

**Session** — The scope of a register of agents, with one entry per agent for its Runs.
New scopes use the working directory; old session and workspace keys stay readable so
existing registrations keep their identity. It is registry bookkeeping, not an external
workspace or a choice of terminal backend. Every live Incarnation is core's.

**Lineage** — A Run, the Run it was started from, that Run's own, and so on: a child's
parent, or the Run whose `runs/<id>/plan` an `implement` builds, however it was started. The only Runs whose agents
a Run's agents are pointed at.

**Hand-off** — What one Run's agent in a Task is told about where to ask: `collie_ask` to
`task`, which opens a **Collaboration Thread** the host takes up the **Authority ladder**. The
prompt names its Task's live **Task chat** and the live planner of the plan in its
**Lineage**, each only while it is live, and tells it to ask rather than stop; the answer comes
back as a `collie_reply` on the Thread, and the builder builds from it, since an amendment the
reply carries never rewrites the ticket being built. What the answer leaves open it decides
and records under `assumed`, or `summary` where its Output has no `assumed`; an Output with
neither is told only to decide. A Heal gets no Hand-off, since it may ask only the Run it heals
([ADR-draft-agents-collaborate-on-threads](docs/adr/draft-agents-collaborate-on-threads.md)). Another Run's agent in the same
role is never named, however recently it was started from the same place. Nothing is typed
into another Run's pane on its behalf.

**Worktree** — The checkout a mutating Run owns: one per branch, because git allows
exactly one worktree per checked-out branch. The branch names the work rather than the path
to it, and new work is generated as `<login>/<task>` — the login of the checkout's **Forge** — rather than asked for, so two
Runs on different work can never key the same checkout
([the order it is resolved in](docs/cli.md#start-a-run)). Its agents' core terminals start
in that checkout, while the Run stays in its Task. A Workflow declares one — `checkout`
in its metadata — and the host
cuts it at admission, before the Run exists, from the checkout the Run starts from: a
directory that is not a git checkout is refused, named. `implement` and `renovate` declare
one; `plan`, `architecture`, `review` and `general` declare none, and the `implement` they chain into
is placed by its own declaration, in the same Task. A `review` Run that fixes its own
findings is given the reviewed branch's checkout when the fix starts, and from then on that
checkout is the Run's: what it verifies is that tree
([ADR-0054](docs/adr/0054-a-reviews-fix-works-in-the-reviewed-branchs-checkout.md)). A
Renovate Run's is the one that holds no branch — see Renovate Run.

A new checkout goes under the `worktrees_directory` setting, by default
`~/.collie/worktrees/<repo>/<branch>`. A branch's existing checkout is found through
`git worktree list` wherever it is, `~/.herdr/worktrees` included, and is never moved.

Collie makes the checkout with `git worktree add`. It outlives the merge request and is
removed only once **Settled**, with `git worktree remove` then `git branch -d`.
Its own remaining agents are ended only after proving their exact Incarnations and that
their work is Quiet. Historical checkouts recorded as Herdr-managed use the same git
removal path.

A Run records the branch, the path, whether Collie created it, and the
moment git wrote the checkout — which is what tells Collie's own checkout from one a
human later made at the same path on the same branch. Old manager and workspace fields
remain readable. A checkout a human made is never removed.

**Settled** — A Collie-created Worktree that holds nothing which exists only there:

- The tree is clean.
- It holds no commit that is not on the remote already.
- Nothing is working in it, and no Run whose work has not landed could be resumed in it.
- Its work has landed: no Task whose Runs used it still owes anything on it, and the merge
  watch read its merge request as merged or closed, on GitHub or GitLab; what settled it
  was recorded (**Landed**); or its remote branch is gone.

A commit is on the remote when a remote-tracking ref contains it, or when it is the head
its merged merge request was merged at. A squash merge leaves the branch's commits on no
branch, and "on the default branch" would keep that checkout for ever. A checkout Collie
made whose branch was switched since is still Collie's, by its path and the moment git
wrote it, and is judged on what it holds now. The installation root, a repository's main checkout
and any checkout a running host serves from are never removed ([ADR-0045](docs/adr/0045-collie-removes-what-it-made-once-nothing-needs-it.md)).
Only then is it removed through git, without a force flag:
git's own refusal to drop a dirty or unmerged checkout is the last guard, so a wrong
judgement can fail to clean but never delete work. The conditions and their order are canonical in `src/worktree.ts` and
`docs/internals.md`.

**Cleanup** — What Collie removes once nothing needs it, and only what it made and can
show it made. Its own directories (the state directory, `~/.cache/collie` and Desktop's)
are its own by where they are, and only kinds it knows are removed from them. A Worktree,
a terminal and a process are proved by Collie's own record of making them.
The host sweeps every ten minutes. `collie cleanup` lists what a sweep would remove now,
how much space that frees, and what Collie keeps and why. `collie cleanup --apply` sweeps
now. In order:

1. A **Finished** Task's record closes after an hour.
2. Its Worktrees go once **Settled**, never while a Task still owes anything on them.
3. For Archived (**History**) Tasks: 7 days after archival, processed cluster messages of terminal Runs are pruned (leaving stopped or parked resumable Runs untouched); 30 days after archival, raw per-request **Token ledger** events are pruned while per-model summary totals remain; 1 year after archival, the Task and every one of its Runs are forgotten together: rows first, then files.

What each kind keeps and why is canonical in
[ADR-0045](docs/adr/0045-collie-removes-what-it-made-once-nothing-needs-it.md). Every
removal is recorded with who asked, and none is forced. A check's processes are proved by
their record or by the marker they run with. Any that no host is collecting are ended,
SIGKILL included, because a check's result is thrown away
(ADR-draft-a-check-ends-with-the-host-that-runs-it).

Apart from that order, Cleanup judges a finished Run's idle agents after `idle_close_ms`
(an hour by default; 0 never), counted from the Run's finish if they went idle before then.
A Run with a Disposition counts as finished here. Core cannot say who views a pane, and that
keeps no agent. A person's message typed into a Claude agent, seen by its UserPromptSubmit
hook, restarts its idle time. Queued Deliveries and open questions also keep an agent. An explicit Stop still
ends a Run's agents. Recovery of a lost core terminal resumes its recorded harness session.
A closed agent stays closed: a steer to it is refused, and the Run's Follow-up is offered.
A live Run's agents are not closed idle (ADR-draft-a-finished-runs-idle-agent-is-closed).
An agent named after its Operation closes once its Output is accepted and its Run starts
another agent, or suspends, parks or waits on a person, unless a person typed into it.
The agent a steer with no target reaches is kept while its Run waits. A Run's last agent is left to the idle close,
and an agent a Workflow names keeps its conversation until its Run ends.
A Workflow-named agent with no later work, such as each review round's fresh reviewer, closes as an Operation's own does.

**Renovate Run** — One execution of the `renovate` Workflow: one repository, from claiming
it in Helle to checking it off in Linear. Its Worktree is detached and roams — it holds no
branch of its own and moves across the Renovate Bot branches it merges, pushing each with
an explicit refspec — so the operator's own checkout is never touched. A Renovate branch
another registered Worktree holds is reported and left alone, never taken and never reached
around with a detached remote-tracking ref.
The one branch it does bind, for an application, is the batch branch the Renovate Bot
branches are merged into: `deps/batch-<YYYY-MM-DD>`, or `collie/batch-<YYYY-MM-DD>` where
the repository's `branchPrefix` covers `deps/`. It is Collie's, so it is never named under
Renovate Bot's `branchPrefix` (`renovate/` by default): the Bot owns every branch there and
marks a request from one it did not make as abandoned.

**Renovate issue** — The one Linear issue a team renovates against: a checklist with one
entry per repository, unchecked when that repository's Renovate Run starts and checked off
when it ends, with that Run's merge request links and outcomes. A Run binds to it at
startup and writes to that issue for the rest of its life, however long it waits in Helle
and whatever cycle it rolls into. Updates are read-modify-write and never rewrite a line
the Run did not add, because several Runs append to one description.

**Tune-up Run** — One execution of the `tune-up` Workflow: one repository made measurably
faster than a pinned base, over at most `cycles` **Cycles**, without giving up behaviour.
It opens one merge request only where its accumulated change, measured against the merge
base that merge request targets, shows a gain; otherwise it finishes with its findings and
no merge request. It is bounded by its Cycles and an optional wall-time limit; what it
spends is recorded as usage and never caps it.

**Cycle** — One hypothesis tried in a **Tune-up Run**: prioritised, made as one bounded
change, verified for correctness and measured, then kept or reverted (only the Run's own
changes), with its findings updated. A reverted or no-op Cycle still counts, and a restart
or resume never gives one back. Not an agent's turn, a plan's dependency cycle or a
Linear cycle.

**Renovated with exceptions** — How a Renovate Run ends when every merge request is
accounted for and the release succeeded, but one or more updates were deferred with the
operator's approval. The exceptions are named in the checklist entry. An unresolved
blocker is not an exception: it leaves the entry unchecked and the Run open.

**Release policy** — A **Project** setting (`manual` or `automatic`, default `manual`)
for who gives the merge **Go** for finished work. In `manual`, a ready merge request gives
its Task a Release action in Needs you. In `automatic`, the host starts a **Release Run**
(grouping a Task's eligible merge requests in stack order) and gives the merge Go while
the policy and current proof hold. The Project's **Manager log** records the host's
starts and Gos with their reasons and evidence. Stage, deploy and explicit human
exceptions still require the operator's Go
([Release policy ADR](docs/adr/draft-a-projects-finished-work-is-released-by-its-release-policy.md)).

**Release Run** — One execution of the `release` Workflow: one merge request taken from
open to landed. It answers **External review comments** until the forge says the merge
request is approved, then asks for a **Go**. On it, it claims in Helle every project it
deploys under, and merges nothing without them unless the human says so.
An application is either staged from its merge request for testing, then merged and
tagged, or merged, tagged and staged from its tag. Either way it goes to production on a
second Go. A package is merged and tagged. Collie merges, and reads from the forge every fact it
decides on. The Run's agent fixes, stages, tags and plays the jobs. It works in the
checkout of the merge request's source branch and is held to the **Checks** of the Run it
was started from. It starts as a child from an implement Run's end menu, from a succeeded
implement Run's `Release` offer — on the card, from the CLI or from chat — or on its own, and then it is still the **Task**'s whose
merge request it is (ADR-draft-a-merge-request-is-released-on-a-humans-go,
ADR-draft-a-tasks-work-is-what-its-runs-worked-on).

Given a set, it starts one child Release Run per merge request. Each keeps its review,
Checks, Go and Helle claims, merges and ends **merged**, without tagging or production.
Once a repository's children have ended, one more Release Run tags their merged work
together and, for an application, stages the tag and asks for production once.
A failed or open child does not prevent that tag; a repository with nothing merged gets
none (ADR-draft-a-release-set-tags-once).

**Stage Run** — One execution of the `stage` Workflow: one open merge request's head put
on stage for testing, unmerged. It is not a release. It asks for no approval, answered or
resolved comments, passed pipeline, mergeability or **Go**. It never merges, tags, pushes,
posts or plays a production job, and runs none of the Run's **Checks**, because it
changes nothing. It holds the Helle claims, and never waits for one while it holds
another. Where someone else holds some, it asks whether to wait for all or stage only what
is free. Collie proves stage per environment from the forge. It holds stage until the
human says `Done`, which rolls stage back, or `Leave it on stage`, and `Stage again` takes
the head as it is then. A failed stage is rolled back. It starts from implement's "What
next?", from a succeeded implement Run's `Stage` offer, or on its own, and it is the
**Task**'s whose merge request it is. Each environment it proves on stage is a link
Artefact on the Run with the role `stage`
(ADR-draft-an-open-merge-request-is-staged-by-a-run-of-its-own).

**External review comment** — A comment on a merge request by anyone but the forge login
Collie acts as, and not a bot's or the forge's own note. A reply in a thread is one of its
own. A **Release Run** answers each one once: fixed, naming the commit, or disputed, saying
why. It never resolves a thread, because that is the reviewer's call.

**Go** — The answer that lets a Run do what cannot be taken back: start a release (claim,
stage, merge, tag), and send one to production. It is asked on the Run once the work is
ready, never at its start, except that a human's own **Release** that started a Release Run
is that Run's first Go for the head it read at its start, while nobody's approval is withdrawn.
The first holds for one head: a head that moves takes it back.
The second holds for what it sends. Before a merge, that is the head on stage, so the same
rule applies. After one, it is one tag and the production jobs that tag names. Who answered
is recorded, never a reason to refuse, except to a **Project Manager**: its **Manager
grants** never let it answer a Go, pick an option that gives one, or start a Release or a
Stage. The one exception is a merge alone into a **Shared branch** of its Project: for a Run
the Manager started, its `merge_shared` grant set to "On its own" is the Go, judged by the
host at each Go against every merge request's target as the forge reads it then, never the
default branch
([ADR-draft-a-merge-request-is-released-on-a-humans-go](docs/adr/draft-a-merge-request-is-released-on-a-humans-go.md) D10).
A **Final merge request** follows its Project's **Release policy**. A Workflow can declare the Go's action and head
or tag on `ask`; the host shows it in **Ready to ship** only while its gates hold.
Merge and Stage from a Release Run use **Ready to release**; Deploy uses the host's
recorded stage proof for that head or tag. Staging an open merge request without merging it is
not one: a **Stage Run** asks for no Go, because its rollback takes it back.

**Layer** — Where a definition is looked up, later wins by name. A Workflow is one `*.workflow.ts` entry, found project `.collie/workflows/` first, then the user's `~/.collie/user/workflows/`, then the installation's `workflows/`; a broken override is reported, never fallen through. A Persona is Markdown, found the same way: the project's `.collie/personas/`, then the user's `~/.collie/user/personas/`, then the installation's `personas/`. Forking takes a baseline definition into a later Layer. The user Layer's files are **shared definitions**: every Machine in a Flock holds the latest edit of each, its removal included, so the user Layer is the Flock's rather than one Machine's ([ADR-0061](docs/adr/0061-a-users-definitions-are-the-flocks.md)).

**Override** — A Persona that declares `extends: <name>` and changes only what it names; everything else still follows the parent in the Layer below. A file without `extends:` replaces the whole Persona, and a full copy records `forked_from_hash` so a parent that has moved on can be marked stale. The merge rules are canonical in `src/definitions.ts` and `docs/authoring.md`. A Workflow is overridden by an entry with the same id, and customised by importing what it keeps.

**Fan-in** — Combining several parallel Outputs into one: an operation handed the other operations' Output files, which reconciles them itself. Nothing unions findings for it.

**Synthesis** — What the fan-in over reviewers writes, or a lone reviewer writes itself: one review of the change, deduplicated across models, disagreements settled from the diff, plus a `summary` and the findings it `dropped` with a reason for each. The complete review is rendered to `review.md` for the human and the loop. A review posts its public rendering: `public_summary` for the MR's audience and findings not marked `internal`. An older Output uses its `summary` as the public summary. Internal findings still count against approval. The fix sees the Synthesis, never the raw reviews.

**Public text** — What Collie sends outside Collie in the human's name: MR/PR notes, replies, titles and descriptions, commit messages, and issue comments outside Collie's own repository. It reads as the human's, for that repository's audience. It never names Collie, a Run, a step, an agent, a card or a `collie` command, and never states a rule only Collie's process has. The host checks it before sending it, and marks Collie's own posts only with a hidden HTML comment ([ADR-draft-public-text-reads-as-the-humans](docs/adr/draft-public-text-reads-as-the-humans.md)).

**Disputed** — A finding the implementer declined, with its reason. The reviewers are shown the reason, and a disputed finding no longer drives the loop, so the Run converges and the human decides. A reviewer who can answer the reason raises it again with a `rebuttal`, which puts the finding back in front of the implementer.

## Baseline Workflows

What each is for, what it needs, and how they chain: `docs/workflows.md`.

- `plan` — interviews the human, then writes `SPEC.md` and one ticket per slice into its Run's plan directory (ADR-0002).
- `implement` — builds from a work source, reviews what it built with the same pass `review` runs, loops on the findings, and opens or updates the merge request last, only where the evidence is there. Then it asks what next, unless started with `then=finish` or `then=release`: `Release` takes its merge request the rest of the way as a child **Release Run**, and `Stage` puts it on stage as a child **Stage Run**, after which it asks again. No architecture or simplification pass: those are work the change asks for, not work every Run does.
- `release` — answers a merge request's External review comments until it is approved, then, on a Go, merges and tags it. An application is staged either from its merge request, for testing before the merge, or from its tag after it, and goes to production on a second Go.
- `stage` — puts an open merge request's head on stage for testing, unmerged, with no approval or Go, under the Helle claims, until the human is done with it.
- `review` — standalone; you pick the target; one complete review, and a synthesis that reconciles the reviewers where more than one axis is asked for.
- `architecture` — runs the architect over the project and reports into its Run's plan directory.
- `renovate` — claims the repository in Helle, merges or accounts for every Renovate Bot merge request, tags and watches the release, and records the result on the team's Renovate issue.
- `general` — one agent does one ad-hoc task in place, in the checkout it was started for or at the Projects root, and the Run ends with the agent's summary. It is for whatever is not planning, building to a merge request, reviewing, renovating or surveying architecture. Work that should land as a merge request is `implement`'s (ADR-0056).

- `investigate` — one investigator reproduces a goal on its Machine, returns findings and closes after its host reports to the requester.

**Requester** — The agent Actor that started a Run, recorded as `requestedBy`: its Run, agent and Machine. Once the started Run settles, its host reports its status, summary or failure and where its full Output is to that address. The report records delivery or why it could not be delivered, without queuing later delivery. A Workflow declaring `closes: "reported"` then closes its own agents and its Task workspace when nothing else needs it.

**Outcome** — The kind of result a Run has to prove, and the evidence that closes it: a feature names what it built, a bug reproduces before it is fixed, a refactor preserves behaviour, an investigation reaches a supported conclusion and may have no patch, docs run what they document, a migration proves it can go back, a performance change shows a gain in the host's **Measurement**. A Run nobody classified is `unspecified` and proves only its **Checks** — never a feature by default.

**Checks** — The commands Collie runs itself to prove one Run. Each is an executable and its arguments, bound argument for argument and run in a tree the Run owns, and nobody approves them. They are the ones given with the start (`run start --verify`, or chat's `start` with `verify`), else the project's `.collie/verify.json` as the Run's base has it, the ref a checkout for it is cut from, whatever the checkout it was started in holds (ADR-draft-a-runs-checks-are-read-where-its-checkout-starts), else the checks remembered for the checkout's remote (`~/.collie/user/verify/<host>/<path>.json`, written by `run intent remember` or chat's `remember_verification`), else `~/.collie/user/verify.json`. The first found is taken whole and kept with the Run: in its Intent's `run_verification`, or in the host's record for a workflow module's Run. Where none of those has any, the Run's own agent names them from what the repository says proves its work, before it builds, and Collie records and runs them without asking. Anyone (a human, chat, or the Run's agent) adds or withdraws a check on a live Run with `run intent verification` (chat's `set_verification`). The gate reads them at every pass. Nobody is asked to approve one, and no start is refused for want of one. A Run whose agent still names none after its gate fixes is held unproved, as a failing check is (ADR-0055). An agent may `collie verify` anything but the Run's own Checks, which only the gate runs: given one, `collie verify` answers with its latest record on the tree, or refuses and names the gate, for a human as for an agent (ADR-draft-a-runs-checks-are-run-by-its-gate). A check may be **left to CI**: its entry names, as `ci`, the merge request pipeline job that proves it. Nobody runs it locally, the gate skips it, and once the merge request is open the Run waits for that job on the merge request's head commit; a failed job is a fix round like a failed check (ADR-draft-a-check-left-to-ci-is-proved-by-its-pipeline-job). Formerly the "approved set"; code still calls them `approved`.

**Artefact** — Material a host retains for inspection, owned by a Run or a **Project** and
addressed by installation, owner, and id. A Run-owned Artefact reads as before: installation,
Run, and id. Content revisions are immutable; seen names an exact revision.
An Attachment remains what the Run was given, an Output remains an agent's structured
answer, and Evidence remains proof. Listing material changes none of those meanings
([ADR-draft-a-run-retains-its-material-by-revision](docs/adr/draft-a-run-retains-its-material-by-revision.md),
[ADR-draft-a-project-keeps-its-own-artefacts](docs/adr/draft-a-project-keeps-its-own-artefacts.md)).
A Project-owned Artefact is a snapshot taken when it is registered; it is given to the
Project's Runs, never copied into them, and is not one of their Attachments.
An external Artefact — a link, Claude artefact, or Site — is identified by its provider
resource within its namespace, or by its URL; what a caller says of it is
**caller-reported**, and only a verified provider reader makes it **provider-verified**.

**Evidence** — A Verification collected at a revision: a command Collie ran, or a pipeline job Collie read from the forge on that commit for a check left to CI. An Output field saying the tests pass is a claim, and is shown as one. The gate before a merge request reads evidence, never claims.

**Tautology** — Work that cannot be wrong, so it shows nothing. It is a test that restates the code, asserts that a mock returns what it was told, or cannot fail. It is a verification of something no change could break, such as a text search for code the change just wrote. It is a comment or doc that says what the code already says, or a criterion true by construction, such as one the base already meets or one that only says text the change adds is there. It is a finding, summary or hand-off that only repeats the goal or the diff. It is a judgement nothing can be reported against, or one that cites its own goal as evidence. Every agent Collie launches is told not to make one and to raise one it finds as a finding. A gate never counts one as proof. A new test shows something only once it has been seen failing. The builder records it failing before the code that makes it pass, and the reviewer raises one never seen failing (ADR-draft-a-tautology-proves-nothing).

**Baseline** — The tests of a check that still fail at the gate, after their **Flake** rerun, run once by Collie where the Run's branch leaves its **Target branch** (the default branch until **Target branch** is built), in the Run's own checkout. When every one of them fails there too, the check is not handed to the implementer: the merge request names those tests as failing before the Run's changes, with the revision. A test the base does not report failing, one that does not exist there included, is the Run's own. A check whose failures name no tests has no baseline, because its exit code cannot establish that the Run added no failures: it stays required on the Run's current tree and goes to the gate fixes (ADR-0034, amended 2026-10-15). For a check left to CI, the baseline is the same job where the branch leaves its target: its failure is excused only where the same failed jobs of its pipeline fail there, each naming failed tests that failed there too.

**Integration** — The Run's **Target branch** (the default branch until **Target branch** is built) merged into its branch where it has moved since, with a merge commit in the Run's own checkout: never a rebase and never a force push. It never touches uncommitted work, never counts a target branch it could not fetch, leaves a conflict for the builder to finish, and is recorded in the Run log as `integrated <branch>@<sha>`. A review is diffed against the merge-base it leaves. Until its merge commit is made, drift reads only the Run's side of it: the target branch's incoming changes are never the Run's evidence, and a work boundary reached with its conflicts open is not judged. Keeping a **Shared branch** current is Integration of the default branch into it.

**Target branch** — The branch a Run's work lands on: its `onto`, else the target of a merge request it was given or carries, as the forge reads it, followed down a **Stacked** stack (where that target is a blocker's branch, the blocker's own target branch), else the default branch. One resolver answers it, and what a Run did against the default branch asks it: **Integration**, the review's base, nothing-to-land, a Change's own tests and drift, the **Baseline**, recovery, a **Prerequisite**'s wait and, for a Change that is not Stacked, the branch cut and publish. A Stacked Change's branch cut and merge request still follow its blocker's branch as the forge reads it, and its review base still holds both its blocker's branch and its target branch, or, where those two cannot be merged cleanly, the blocker's branch alone. A Run inherits its Task's or parent's `onto` ([ADR-draft-tasks-merge-into-a-shared-branch](docs/adr/draft-tasks-merge-into-a-shared-branch.md)). To be built: today there is no `onto` and no resolver, so all of these use the default branch, and only a Stacked Change's branch cut, merge request target and review base also follow its blocker.

**Shared branch** — A long-lived branch of a **Project**'s repository, named by the Project. Several Tasks' merge requests merge into it, and it reaches the default branch through its own **Final merge request**. To be built, with **Target branch**. The UI never says "integration branch": that name would clash with **Integration** ([ADR-draft-tasks-merge-into-a-shared-branch](docs/adr/draft-tasks-merge-into-a-shared-branch.md)).

**Final merge request** — The one merge request from a **Shared branch** onto the default branch. It is opened by a `final` Run of the `shared-branch` Workflow and belongs to the shared branch's Task, the only place Release and Stage are offered for that branch's work. To be built ([ADR-draft-tasks-merge-into-a-shared-branch](docs/adr/draft-tasks-merge-into-a-shared-branch.md)).

**Merged in** — A Task whose merge request merged into a **Shared branch**. It is **Landed** as any merged one already is; to be built, its status names the branch: "Merged into `<branch>`". One the **Project Manager** merged under its grant also carries its receipt (who, when, the merge sha) and **Revert the merge**; once reverted, it reads "Reverted on `<branch>`".

**Eligible approver** — One the forge allows to approve a merge request under its rules for the target branch: a code owner, or an approval rule's eligible approver. Read from the forge, never inferred, and unknown where the forge does not say, in which case the Task says the forge does not say who may approve. Whether the human is one is a read of its own: a Task waiting on an approval is in **Needs you** only where the forge says the human may give it, and stays where it is when the forge says no or does not say, whether or not the others are known.

**Revert the merge** — A merge request on the target branch that reverts a merged merge request's merge commit, opened by a `revert-merge` Run in the same Task: the **Undo** of a **Project Manager**'s merge. It never pushes to the branch, merges or force-pushes; a rebase merge of several commits has no single commit to revert and is refused.

**Acceptance criterion** — One checkbox under a ticket's Acceptance criteria heading: something the implement Run can show before its merge request. The builder's Output answers each with how it is met (a test, a file), `not met: <reason>`, or `after merge: <reason>` where only CI, a merge or a deploy can show it. One unanswered or not met goes back to the builder before any reviewer sees the work, and the criteria are read again before each hand-back, so an amended ticket is judged as it reads now. The reviewer is shown every answer, and raises as blocking an `after merge` the Run could have shown. An outcome the planner already knows only a merge or a deploy can show is listed under the ticket's `## After merge` heading instead, and is not a criterion. Both reach the merge request under **Not settled by the run** (ADR-draft-a-criterion-is-what-the-run-can-show-before-its-merge-request). Anyone may **tick** a criterion to record that they checked it by hand: a Task record naming who and when, which holds while the criterion reads the same. Only a human's tick counts as checked; an agent's reads as that agent saying it is met. A tick is not proof: Release warns about criteria no human ticked and never refuses for them (that ADR's D5).

**Check pass** — One run of one of a Run's **Checks** by Collie, or the pass on this tree it
relies on instead, with why it runs: `gate` on the
Run's branch, `rerun` of only the tests that just failed, on the same tree, to tell a
**Flake**, `baseline` where the branch left its **Target branch** (the default branch until **Target branch** is built), `recheck` of a whole check
whose failures name no tests, on the same tree, `fix` after gate fix N, `finish` at the
Run's end, `ci` for a check left to CI, read from the merge request's pipeline, or a plain
`check`. A Check whose latest record is an expected-red reproduction on an earlier tree
owes its pass here, as one that passed only earlier does; neither is a failure. Past that one `recheck`, a check is not run whole again on a tree it already
failed on: after a gate fix that left the tree as it was, the records on that tree stand.
A resume of a Run held unproved is the exception, because a repair can be outside the tree:
each check still failing there runs whole once more (ADR-0034, amended 2026-10-19). A pass
on this tree is relied on only if this host collected it: a restart is when something
outside the tree may have been repaired, so a check it did not collect runs again. Where no
record is relied on, the Run's log says why, with one reason: no record, another command,
another tree, an unstable or expected-red record, another environment, or a record from
before this host started. Identical requests for a check while it runs (same Run, command,
directory, tree and environment) share its one process and one record, which says it
answered each. The pass is the Workflow's declaration, never read off its
id. While it runs, the card and chat say the check, the pass, how long it has run against
how long it usually takes, and where its output is being written (ADR-0042).

**Flake** — A test of one of a Run's **Checks** that failed, then passed when Collie ran it
again alone on the same tree. A test the branch adds or changes is never a Flake: one that
fails, then passes alone, is still the Run's own and goes to the gate fixes. Collie reads which tests failed from the check's own output,
for a runner whose output it knows (bun test first), and reruns only those, once. A flake is
not a gap the gate fixes are handed, and never a pass: the merge request names it under
**Not settled by the run**. A check whose failures name no tests has no flakes, only its
whole `recheck`. A check left to CI whose job failed and then passed when retried is a Flake
only where the failed attempt names no test of the branch's own: one whose file the branch
adds or changes, or whose name holds a string a line the branch adds holds. One that does is
a failed job: it goes to a fix round, at implement and at Release alike, and never proves the
check (ADR-0034, amended 2026-10-15, amended 2026-11-11;
[ADR-draft-a-check-left-to-ci-is-proved-by-its-pipeline-job](docs/adr/draft-a-check-left-to-ci-is-proved-by-its-pipeline-job.md)).
Such a Flake's record names the tests its failed attempts named, and its proof counts the
failed attempts that named each, so a test that keeps flaking can be found.

**Obstacle** — What is identifiably in a Run's way, in one sentence: a command failing several times in a row the same way. It is shown to the human and given to the next prompt so the approach can change. It stops nothing.

**Slice** — One item of a list of work — a ticket's build — known by its name, never by where it sits. It has its own prompt and its own Output, is built by an agent of its own, given the **Hand-over**, and is accepted when the Run's **Checks** pass on its pushed head and one fresh reviewer reports nothing blocking, and is handed only its ticket and a few lines of fact about the items before it — their commits and what they verified, never their transcripts. A replayed or resumed Run reuses the items already done and does only what is left. `run metrics` counts each Slice once, by its name, at its latest status, and the tokens its agent used on it under its name as the step.

**Choice** — A question a Run asks the human with `ask`, from a closed set of options. Each option is a solution: an id, a title, a one-line detail, and whether it is the **Recommended solution**, which every front door lists first. What the answer does next — start another Workflow, prompt an agent, post a review, stop — is the Workflow's own code. An answer names a solution's id or its title; one outside the options, or a second answer to one already answered, is refused and starts nothing. A Workflow that recommends none, or more than one, is not stopped: the Choice is posted unmarked with a shortfall. One of fewer than three options also offers **Hold the Run**, which holds the Run with reason `held at question <name>` and answers nothing. Its **Steering entry** supersedes it rather than answering it, and it is asked again once that work ends (**Superseded question**) (ADR-draft-a-runs-question-is-a-questionnaire).

**Recommended solution** — The one option of a question that Collie or the asking agent recommends, marked and listed first. It is never a default or an approval: nothing selects, submits or times out into it, and picking it answers that question and grants nothing else (ADR-draft-a-runs-question-is-a-questionnaire).

**Steering entry** — The free-text entry last on every question, for "none of these; do this instead". It sends the human's words to the Run's agent as a human's Delivery — the agent that asked, or `run steer`'s default for a Workflow's — and never counts as an answer: the question is superseded (**Superseded question**). Empty words are never sent.

**Chain** — Starting another Workflow from a Run, with `child`: typed input decoded against the child's schema before it is admitted, a stable invocation name, and the child recorded as this Run's. Replaying the parent reuses the child it already has. A child started as work of its own is a Task of its own, and still this Run's. A fan-out chains several at once, one per Change a plan names; see Change run.

**Plan directory** — SPEC.md and the ticket files: the hand-off to `implement`, never in the repository. It has one of two owners. A Run's is the `plan/` folder inside the Run that planned it. A Task's is a **Task spec** revision a Run was started from, written out once in the Task's own folder and read in place by every Run started from it, never copied into a Run or rewritten (ADR-draft-a-task-is-planned-in-its-own-chat). Every ticket names the repository it changes with a `Repo:` line: a path under the Run's root, `.` for the root itself, never absolute and never containing `..`.

**Projects root** — The one directory every checkout a human works in lives under: the gitte folder by default, else a configured one. A Run started from the Home is rooted there, because the Home has no checkout of its own and the human names none; a plan's `Repo:` lines are then paths under it.

**Change** — One merge request's worth of a plan's work in one repository. Its tickets are named by a `Change:` line, or belong to the repository's default Change. It has its own branch: the plan's for the default Change, else the plan's with `--<name>` appended. A Change is its repository and its name, so one name in two repositories is two Changes.

**Change run** — One child Run of a fan-out, owning one Change's branch and merge request and building only that Change's tickets.

**Stacked** — A Change blocked by another Change in the same repository. Its branch is cut from the blocker's, and its merge request targets the blocker's branch. When the blocker merges, Collie moves an open request still targeting that branch to the blocker’s target, preserving a retarget already made by the forge or a person. [Shared branches](docs/adr/draft-tasks-merge-into-a-shared-branch.md) keep their own merge flow. A [release set](docs/adr/draft-a-release-set-tags-once.md) requires its members to reach the default branch.

**Wave** — The Change runs a fan-out starts together: those whose tickets are blocked by no ticket of a Change run still going. Ticket order inside a Change is its Change run's; order between Changes, in one repository or several, is the wave's. A plan whose Changes block each other in a cycle has no wave order and is refused, as is one whose "Blocked by" line names something that is not a ticket of the plan, or which numbers two tickets the same so that such a line cannot say which it means.

**Prerequisite** — another Run's Change that a ticket needs merged before it is built. The ticket names it on its `Needs merged:` line, as a Run id and that Run's Change name, with no name for the Run's default Change. It is always in the ticket's own repository. Its Change run builds what it can, then waits until the prerequisite is on the ticket's **Target branch** (the default branch until **Target branch** is built), and merges that branch in before the ticket's build. A ticket of the same plan is named by `Blocked by` instead (ADR-draft-a-change-waits-on-another-runs-change-to-merge).

**Deferred** — Architecture candidates the architect chose not to apply unattended, kept in the summary for the human.

**Launch flow** — The two questions between "run a workflow" and a Run: which Workflow, and
what the human wants, in their own words. The words fill the Workflow's launch Input — the
one field it hints with `goal`, `work-source`, `diff-target` or `repository` — where
they are a value of its kind, and otherwise say where the work is; every other Input is
inferred or left empty, and a start that still lacks one is
refused with the reason rather than asked again. Where the work happens is never asked:
outside the Home it is the checkout the human is in, and from the Home it is the
**Projects root** or the checkout the words point at. What it inferred is shown in one line
before the Run starts. It is the human's front door only: an agent's start is given
everything explicitly (see **Input**). The one thing it says about the Run's questions is
its **Reach**, chosen on the start row; the rest are asked when the Run reaches them, with
the work they decide about in front of the human. It is asked on the board, for a start made there; a question a Run answers is a file in its Run directory instead.

**Reach** — How far a Run goes before it asks what next: the Input a Workflow hints with
`reach`, each value titled for the human (`plan`'s and `implement`'s `then`). The board's
start row offers each, and a start from the board or a chat remembers the one chosen as the
default for that Workflow in that project — `projects-root` for a start rooted at the
Projects root, else its remote, else its directory — as the shared
setting `launch_reach.<workflow>.<project>`, which Settings does not show. The next launch
offers it first; with none saved the first is empty, which asks as before. A typed
`collie run start` gives it with `--input` and neither reads nor saves it.

**Flow** — A Task drawn as the work it took. Each of its Runs is shown on its Machine, as the
**Steps** it ran and is running, each with its attempts, waits and evidence. Around them are
the Steps its path still expects, its children and Change runs by **Wave**, the follow-up it
offers, and its merge request's way through CI, merge and deploy. The host builds it from
what each Run recorded and what its module declares, so every front door reads one model. It
draws what is recorded or declared and guesses nothing else. It is neither the forge's
pipeline, which is one of its nodes, nor the **Launch flow**
([ADR-draft-a-step-is-declared-where-its-work-is-written](docs/adr/draft-a-step-is-declared-where-its-work-is-written.md)).

**Selection** — The Task whose record is open on the board, and what chat means by "it"
([ADR-0012](docs/adr/0012-the-boards-selection-is-an-explicit-chat-input.md)). Held by a
stable id — a Task id, a Run id — never an index, because the sections re-sort under it.
Changing it is a change in what is read, not in what is true: the record and the one merge
request behind it are produced for the Selection, and a read superseded by a newer one is
interrupted rather than finished. An action is never applied to it: every action on the
board belongs to the card it is on. In **Desktop** it is the card last clicked, whether or
not its record is open, and it is what the Flock chat's chip is about: opening a card's
record selects that card, and a click on the board's background, Escape outside a field or a
message sent clears it. A message sent with a Selection keeps it: the message shows that
card's name as a pill for as long as the conversation is kept, and the pill opens its record.

**Control Plane** — The board as a human works it: what is running, where it is heading and what needs them. A view over the run dirs and the register that holds no state of its own, so closing it loses nothing. It is drawn in **Desktop**, and its actions and what they mean are in `docs/using.md`.

**Work boundary** — The moment immediately before a reused agent that has finished its
previous work is given the next piece: a Workflow's next operation on the same agent, a
fix round's next iteration. Collie waits there until core reports the agent idle, and
only then reads that harness's current-context measure and, at or above the user-wide
`compact_at_tokens`, asks it to compact natively before sending anything. Not a liveness
nudge, not a mid-step recovery message, and not a human typing in the pane — none of those
are work. A freshly launched agent has no boundary before its first piece of work. What
Collie does with each outcome, and what it shows while a compaction is unresolved past five
minutes (it keeps waiting and sends the work once the compaction ends):
`docs/using.md`.

**Notification** — The only channel from an unattended Run to the person who started it, so what is not worth interrupting for is not sent at all. One title shape — `<repo> · <slug> <what happened>` — one taxonomy in `src/notify.ts`, once per `(run, kind, step)`, and never a reason for a Run to fail. Shown by each Desktop connected to the Run's host, and dropped where none is.

**Schedule** — A start saved with when to make it: a name, a cron expression read in a
time zone, and the start as an agent's start gives one — the Workflow, every Input, the
checkout. A Machine's, kept by its **Host** and fired by no other: that host's engine
sleeps a durable workflow execution until each occurrence, one after another. Whoever adds it
chooses that Machine, every listing names it, and moving it to another Machine adds it
there paused, removes it here and resumes it there, with both Machines reachable. No other
Machine fires it in its place. Checked when it is added as such a start is. Missed occurrences — the Machine off, or its host not started — collapse into
one, started late. An occurrence that falls due while the Run the Schedule last started has
not settled waits for it, so a Schedule has one Run going at a time. Pausing stops it
without catching up. A Run it starts is any Run, placed as a fresh start, and its record
says which Schedule started it ([ADR-0052](docs/adr/0052-a-schedule-is-a-saved-start-its-host-fires.md)).
A **Project Manager**'s check-in is a Schedule whose occurrence wakes that Manager and
starts no Run, and does nothing in its quiet hours ([ADR-draft-news-wakes-the-project-that-owns-it](docs/adr/draft-news-wakes-the-project-that-owns-it.md)).

**Self-improve Run** — One execution of the shipped `self-improve` Workflow, in a project's checkout: one day of Runs, that project's (`runs=checkout`) or its whole Machine's (`runs=machine`, which alone files Collie's own `defect`s), read with the installed `retro` skill, what they show is wrong filed or commented on that checkout's forge, and up to `improvements` **Improvements** started and waited on ([ADR-0053](docs/adr/0053-collie-files-and-fixes-what-its-own-runs-show.md)).

**Improvement** — One merge request's worth of issues a **Self-improve Run** filed new: a `plan` child that is a Task of its own, started with `then=implement`, whose goal is those issues and whose merge request closes them. Nobody is asked anything until the merge.
Not a shared setting: its checkout is a path on one Machine.

**Ownership** — Who holds something that must have one owner. A claim stands while its process answers and is still the one that wrote it, and one whose process answers but whose identity cannot be read stands too: "I could not tell" is not permission to take over. It decides which process may be the host for a state directory; canonical in `src/lock.ts`.

**Attention** — What a Run wants from whoever is watching it, as one classification both
front doors render: a pending question, drift Collie could not settle, a completed Run, an
interruption, or nothing yet.
Additive to the lifecycle status rather than a redefinition of it — `waiting` still means
"has not settled" for every existing wait and fan-out — and derived from what the Run
already recorded: the question it is asking, the drift it left, and how its execution
ended. It carries a stable reason code, the sentence a human reads and the actions that
are valid now. What none of the recorded facts settle is said to be unsettled, never guessed.
`collie run wait --until attention`, `run show` and a card's own record are three readings
of this one value; canonical in `src/attention.ts`, with the reason codes in
`docs/cli.md`.
