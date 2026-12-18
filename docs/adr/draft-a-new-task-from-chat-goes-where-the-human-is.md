# A new Task from chat goes where the human is

**Status: draft.**

## Decision

**D1. Desktop's chats file a new Task where the human is.** In the Flock chat and a Project chat whose host serves no Manager, a `create_task` or a `start` without `task` that names no `project` is filed in the **Open Project** only when its work fits that Project's repository. Otherwise it is refused, listing the Projects that fit, and the chat asks the human: a fitting Project, a new one (adopting a matching Suggested Project), or none.

**D2. The host judges fit.** Only the host resolves a workspace to its repository, so the chat sends the Open Project with `fit` and the host files or refuses. It never asks. A Project named without `fit` still takes any Task: a Project never bounds which Tasks it holds.

**D3. A Project can be named on any Machine.** `create_task` and `start` take a ProjectRef, as `task_file` does. The Task runs where its workspace or Machine says and is filed into the Project wherever that is kept.

**D4. Only new Tasks.** A start into a named Task, and a start whose placement joins a Task's work, keep that Task's Project. Follow-ups, offers, deliveries and resumes are untouched.

## Consequences

A Task opened from Desktop's chat is Unsorted only when the human chose that. Task chats, Native chat, MCP and CLI callers keep filing as they always have, with the same new `project` forms open to them. A `create_task` without a workspace fits any Project, so a later start on that Task in another repository is not checked; the prompt has the chat open work with one `start` instead.
