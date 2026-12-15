# Desktop holds several terminals, and a Task's chat runs in core

**Status: proposed.** Amends [ADR-0044](0044-go-to-pane-opens-the-pane-in-desktop.md):
Desktop holds several core terminals at once, each with a header frame, and a Task's chat
is a core terminal its host starts.

## What was true before

Desktop held one terminal at a time. Opening a pane, in the Task record's Terminal tab or
in a Flow Step, ended the one before, so a human could not watch a Run's implementer beside
the conversation about its Task. A pane said nothing about which harness, model or Machine
it ran on, or whether its agent was working, waiting on the human or idle.

Desktop drew the Task chat itself, on the PC, in the Task's checkout only when that
checkout was on the PC, and it ended when Desktop quit. It was not the harness's own TUI,
and an agent could not open it. `collie chat --task` already built the launch a Task chat
needs: Claude Code, Collie tools, the Task context as system prompt, and a `task-turn` hook
that keeps each message the human sends as a Task note. It ran in the caller's own terminal.

Handing a Task to an agent in a pane meant copying its id by hand.

## Decision

**D1. Several panes.** Each pane is its own attachment over the Machine's route
(ADR-0044 D2), with a pane id. A pane is attached only while it is drawn: the shown tab,
both sides of a two-pane split, and each pop-out window. A tab that is not drawn is
released and attached again when chosen. A pane is drawn in one place at a time: choosing
one already drawn focuses it there. This keeps ADR-0044 D4 for each pane.
Turned down: keeping hidden tabs attached. That holds core's layout to Desktop's size for
panes nobody sees, against D4.

**D2. The frame.** Each pane's header names its label (Task chat, or the agent's role),
its status, its harness and model, and its Machine. Status is Working for core's
`working`, Waiting on you for `blocked`, and Idle for anything else. The model reads
"default" where it is the harness's own. Each comes from facts Desktop is served: the
board's agent entries, the Run record's agents and `TaskView.chat`. None comes from what
the pane shows, so ADR-0044 D3 holds. A tab that is not drawn still shows its status,
because the status comes from the board, not from the attachment.
Turned down: reading status or names from the pane's contents. That breaks D3.

**D3. Keys and Run agents.** Keys go to the focused pane, the one last clicked or chosen.
Run agents' panes stay writable, as ADR-0044 D1 says. **Task chat**'s rule that a human
talks about a Task's work through its Task chat stays guidance, not a lock.
Turned down: read-only Run panes, as the design prototype drew them. A harness prompt in a
Run's agent, such as a trust or permission dialog, would then be unanswerable from Desktop.

**D4. The Task chat runs in core, started by its host.** A `task_chat` action, open to
every actor and recorded with it ([ADR-0039](0039-every-operation-records-who-asked.md)),
finds the Task's live chat terminal or starts one, as the Home's Native chat is started.
It uses the launch `collie chat --task` builds: Claude Code on its default model, Collie
tools, the Task context as system prompt, and the `task-turn` hook that keeps each message
the human sends as a Task note. It runs in the Task's own checkout while one is on disk,
else in the Task's own folder in the host's state directory. Core labels on the terminal
name the Task, so the host finds it again from core's roster. There is at most one per
Task, and it outlives Desktop. Desktop draws today's Task chat only against an older host
that refuses `task_chat` as an unknown action. Any other failure from a host that knows the
action, such as a launch that fails, is shown as that failure, never answered with a drawn
chat on the PC.
Turned down:

- Desktop launching it. It would die with Desktop, run on the PC instead of the Task's
  Machine, and be out of reach for agents, against Invariant 1.
- Asking the agent to post the human's words with `task_post`. The hook already keeps
  them, without relying on the agent remembering.
- A choice of harness. Pi has no hook to keep the human's words, so the Task chat is
  Claude Code.

**D5. A reference.** A Task is handed to a pane as `<machine>:<task id>`, such as
`vm-mk:task-fc021352`, the form Collie tools already resolve. It is typed into the pane as
one paste with a trailing space and no Enter, the way files given to a pane are typed
([ADR-0065](0065-a-file-given-to-a-pane-is-placed-on-its-machine.md)), so the human can
finish the sentence before sending it.
Turned down: reading the pane for references or OSC 8 links. That breaks D3, and harnesses
do not emit such links.

## Consequences

- An older Desktop never sends `task_chat` and keeps its drawn Task chat. `TaskView.chat`
  is optional, so `TaskView` stays at protocol 5 and an older Desktop ignores it.
- Each drawn pane is its own `herdr-core connect`, a process on the PC; core reaches a
  remote Machine's terminal over that Machine's SSH master. Nothing caps them beyond what
  is drawn.
- What the human types into the Task chat stays in the TUI. Desktop never reads it; the
  hook keeps it as Task notes, which the Task's next Hand-over reads.
- A Task chat ends when its harness exits. Finished Tasks' chats are not ended for them.
