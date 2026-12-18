# An implement Slice is built by an agent of its own and handed back, never failed

**Status: draft.** Decided in a grill with mk on 2026-11-30. Switched over (D13) on 2026-12-02 after 10 trial Runs: the Slice path is implement's only path, and supersedes [ADR-draft-a-ticket-is-built-by-an-agent-of-its-own](draft-a-ticket-is-built-by-an-agent-of-its-own.md). The project-boards PR (cego/collie#576) carries Task context and Queued Tasks, which this ADR builds on.

## What was true before

- **Runs broke and could not be fixed.** An implement Run parked or failed on things its own agent could have fixed: a Check failing in a file it never touched, an Output that did not decode, a lint warning. Recovery, Heal, the Tautology gate, the Clearance limit and the wording filter each added a way to stop. Supervision cost more than the work.
- **Agents got narrow inside Collie.** Personas and gates told them to stay in scope, so they refused to fix what they met.
- **Sessions were a setting.** `agent_sessions` (`run`, `round`, `ticket`) and `inline_plan` chose how many agents a Run used.
- **Loop agents never closed.** The idle-agent cleanup keeps any agent whose viewer core cannot report (`unattended` defaults to false and no caller sets it). 142 leaked agents used 30 GB on vm-mk.
- **Humans spoke to loop agents.** Steering and takeover typed into a Run's own panes mid-turn.

## Decision

**D1. Scope.** The new path is implement only (Q1). Plan keeps its shape but drops grill and second opinion (Q5), and always runs before implement (Q6).

**D2. One agent per Slice.** Each **Slice** is built by an agent of its own, given the **Hand-over** (Q2). The planner builds Slice 1 (Q6). `agent_sessions` and `inline_plan` are removed. The reason is small context, not narrow scope: the agent still fixes whatever it meets.

**D3. Acceptance.** A Slice is accepted when the Run's **Checks** pass on its pushed head and one fresh reviewer reports nothing blocking (Q3, Q5). Nothing else counts, and there is no rally.

**D4. Done.** A Run is done when its merge request is open with CI green. Launch reach decides the merge (Q4).

**D5. Fix, don't fail.** Everything goes back to the Slice's agent (Q7):

- an Output that does not decode, returned with the decode error (Q24);
- Checks that already fail before the change (Q26);
- review findings.

A Run stops only on **No progress** (Q23) or on a decision only the user can make. Transient failures (rate limits, network, a harness crash, herdr not ready) are retried with backoff for up to an hour each and never count as a round (Q28).

**No progress** evaluates structured progress metadata alongside cited files (failing test identifiers and counts, Check result/exit digests, and blocking review finding sets):

- When a Check cites only test files or a review finding cites a single file, any non-empty workspace edit (production code, helpers, fixtures, tests, or configuration) counts as a meaningful attempt rather than stopping at round 2.
- Shrinking or turning over the failing test set or blocking review finding set across rounds resets the repeated-failure stagnation counter even when the coarse Check name stays the same.
- Empty diffs with identical failures, identical non-shrinking failure signatures repeating for 3 consecutive rounds, or reaching the 6-round cap still trigger **No progress** deterministically.

On the first **No progress** trigger inside a Slice or inside the whole-change gate, Collie performs one bounded host-orchestrated recovery handover instead of parking immediately. Collie retires the wedged builder through the `takesOver` / `handOver` seam, re-runs agent selection to launch one fresh implementer incarnation, and includes a concise diagnostic Hand-over summarizing prior rounds' failure signatures, files touched, prior builder notes, and the stagnation reason. Round tracking resets for that single fresh cycle. If the fresh incarnation also triggers **No progress**, the Run parks with cause `no-progress` (`needs-you`) without a second fresh-agent handover and without launching an external Heal Run (D12).

**D6. What agents hand back** (Q24):

- the builder: a note (what changed, what it fixed on the way, what it assumed) and its pushed head;
- the reviewer: findings, each blocking or not, with file:line and why.

**D7. Disputes and questions.** A finding the builder disputes is settled by the Project Manager when one is running, otherwise by the user (Q25). A mid-Slice question goes to the Project Manager. Without one, the agent decides, records the assumption in **Task context** and its note, and carries on. It asks the user only for a decision that is theirs (Q31).

**D8. The trimmed Hand-over** carries (Q27):

- the Task's goal and Task context;
- the Slice's ticket;
- one line per accepted Slice;
- the Checks;
- the branch and head.

No transcripts, resolved findings or workflow prose.

**D9. Agent lifetime.** A loop agent always closes when its part is accepted. There is no takeover exception (Q8, Q21). The idle-agent verdict stops keeping agents only because core cannot say who views them.

**D10. Humans talk to a Task chat, not a Run's agents** (Q12–Q15, Q20, Q21):

- What a human says becomes a **Task note**, read at the next Hand-over. Nothing is typed into a pane mid-turn.
- A **Task chat** is a fresh agent each time, seeded from Task context, with the same setup as **Project chat** (Q10, Q11). It opens from the board, a Desktop card, or `collie chat --task <id>`.
- While a Slice is building, the chat acts through Collie. It edits code only when the Run is held, finished or parked.

**D11. Fallback.** The implementer's fallback is codex `gpt-6.2-sol` (Q9).

**D12. Removed on the new path** (Q29): Heal, the Tautology gate, the Clearance limit and the wording filter's park. D3, D5 and **No progress** replace them.

**D13. Switch-over** (Q30). The new path runs beside the old one for 10 implement Runs. If it is at least as good on zero-touch rate (Runs that reached an open MR with CI green and no human) and on tokens per merged MR, it becomes the only implement path and the old code is deleted in the same change.

**D14. Order** (Q22):

1. Land project-boards.
2. Build the new implement path and the agent-lifetime fix on master, in parallel.
3. Build Task chat on top of project-boards.

## Considered

- **Patch the existing path.** Each gate was a reasonable fix for one failure, and together they made Runs that stop instead of finishing. Rejected.
- **Go headless (no herdr panes).** Rejected. herdr-core works in another system, and the pane problems have root causes (D9) that can be fixed.
- **A rally of reviewers, or a second reviewer to settle disputes.** Rejected. It multiplies rounds without a better verdict (D3, D7).
- **Resume a Run's agent for a human.** Rejected. It puts a person into a loop agent's context mid-turn; a fresh Task chat seeded from Task context does not (D10).
