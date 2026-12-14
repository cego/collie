# News wakes the Project that owns it

**Status: accepted, to be built.** The design's A6: ownership (D1–D5) and the wake part
(D6–D11), which wakes the host-run Project Manager of
[ADR-draft-a-project-manager-is-a-long-lived-agent-of-its-project](draft-a-project-manager-is-a-long-lived-agent-of-its-project.md). Builds on
[ADR-0011](0011-the-conversation-is-a-native-harness.md) (News, its receipts per
conversation and the Flock chat speaking first) and
[ADR-draft-a-projects-board-and-chat-share-a-scope](draft-a-projects-board-and-chat-share-a-scope.md)
(a Project's chat).

News is the Herd's journal of what Collie noticed: halts, pending Choices, outcomes,
repeated failures and disputed reviews. In Desktop, only the Flock chat heard it; a Herd's
Native chat heard its own Herd's. A Project's chat
neither heard it nor spoke first, so a Project's thread learned about its Runs only when
a cron polled. The Flock chat heard every Project's News, whether or not it was the one
that should act on it.

## Decision

**D1. A News item is owned by the Project its Run's Task is in when the item is read.**
An item whose Task is in no Project, or which has no Run, is owned by no Project. The host
derives the owner when it answers `news`, from the item's Run, that Run's Task and the
Task's Project at that moment, and answers each item with it as an optional
`project: { installation, id }`, the shape a Task's Project already has. Nothing new is
written to the journal. So items written before this decision have owners too, and a Task
moved to another Project takes its News with it: a conversation that has not read an item
hears it in the new Project, even if another conversation already read it.

**D2. Receipts stay per conversation**, as they are. Ownership decides which conversation
is given an item. It never settles an item for another conversation.

**D3. Each conversation hears its own News.** The host stamps the owner; Desktop decides
which of its conversations hears each item.

- A Project's chat hears its Project's items. Desktop keeps one for every unarchived
  Project it knows, from the moment it starts and whenever the Project list changes. Its
  harness starts only on its first turn, so an idle Project costs nothing, and a Project
  chat nobody has opened since Desktop started still speaks first.
- The Flock chat hears every item no listening Project chat can take: an item with no
  Project, or one whose Project is archived, or unknown to this Desktop. It says why the
  item came to it. No News is lost by a Project going away.
- Task chats hear no News.
- The Native chat in a Herd's Home is unchanged and still hears its whole Herd.

A Desktop on a host from before this decision sees no owner on any item and gives them all
to the Flock chat, as before. An older Desktop ignores the field.

**D4. Urgent News starts a turn at once; routine News waits for a warm cache.** A
`decision` or `consequential` item not yet spoken of starts a turn of Desktop's own when
the conversation is idle. A routine or try-it item starts one only while the
conversation's prompt cache is warm, meaning its last turn ended less than 5 minutes ago.
Otherwise it goes with that conversation's next turn. The 5 minutes is one value for every
harness: a routine event must never pay for a cold start, and no harness is known to keep
its cache longer. It becomes a per-harness value if one is shown to differ. The rule holds
for the Flock chat and every Project chat alike. Desktop's existing `proactive` setting
and the header bell govern both: one switch quiets them all.

**D5. What is left for the Project Manager.** The host's derivation in D1 is what the
host-run Project Manager builds its wake policy on (D6–D11). On a host that serves no
Manager, the host wakes nobody, so while Desktop is closed no Project chat hears its
Project's News. Where the host serves a listening Manager, D3's Project chat is not kept
for that Project: the Manager hears its items instead, and a paused Manager's items go to
the Flock chat. The listeners of D3 are
unchanged by this: a Herd's Native chat still hears its whole Herd, and in a running
Desktop an archived or unknown Project's items still go to the Flock chat. A Manager's escalations stay Proposals under Needs you. Escalation as News is
decided by
[ADR-draft-a-project-managers-authority-is-granted-per-project](draft-a-project-managers-authority-is-granted-per-project.md)
D9: an ownerless urgent item the Flock chat hears.

**D6. Each Project has a wake policy, on its Project record.** It is set through
`manager_set`, as every actor sets it:

- `routine`: `warm` (the default) or `next`;
- `quiet`: a `{from, to}` window in the host's time zone, or none (the default);
- `checkIn`: `off` (the default), `30m` or `2h`.

**D7. A Manager judges News by D4's one predicate.** A `decision` or `consequential` item
is urgent, a Run ending included; a `routine` or `try-it` item is routine. Warm means the
Manager's last turn ended less than 5 minutes ago, D4's one value. The judgement is made
only when the host learns something: it journals a News item, core reports the Manager's
turn ended ([ADR-draft-the-host-works-only-when-asked-or-told](draft-the-host-works-only-when-asked-or-told.md)
D13), an actor uses `manager_tell`, or the check-in fires. Nothing is polled (D1 and D14
there).

- An urgent item wakes the Manager now, or when its current turn ends.
- A routine item wakes it now only when the policy is `warm`, it is outside quiet hours,
  the Manager is idle and warm.
- Otherwise the item is **held**. A held item has no receipt for the Manager's
  conversation yet.

**D8. Every wake carries everything held.** A wake is one Delivery into the Manager's pane
holding every held item, bounded as a News batch is, with the count it left out, so
several events cost one turn. Its conversation is `manager:<project>`, with receipts of its
own (D2). Its items are recorded `read` for it when the Dispatcher confirms the turn
started, or `uncertain` as any News send is. The Manager's journal on the host records
each wake: when, what woke it, the items it carried and the Delivery. `manager_tell`
delivers an actor's words the same way, with everything held; with no words it is a wake.

**D9. Pause stops its wakes.** A paused Manager is delivered nothing and its check-in does
not fire. Its Project reads to Desktop as having no listening Manager, so its News goes to
the Flock chat until it is resumed.

**D10. The check-in is a Schedule whose occurrence wakes the Manager.** `manager_set` keeps
one [Schedule](0052-a-schedule-is-a-saved-start-its-host-fires.md) on the Project's host
for each Project with a check-in. Its occurrence starts no Run: it wakes that Manager with
what is held, or with a short look at its live Tasks when nothing is. It does nothing in
quiet hours. It is listed with the other Schedules, and its saved start keeps a Workflow
name so an older Desktop still decodes it. Turning the check-in off, or archiving the
Project, removes it.

**D11. An item reaches the host that keeps its Project.** A Task's Runs may run on another
Machine than the one that keeps its Project. When a host journals an item whose Project is
kept on another Machine, it offers the item to that Machine's host over the paired link
([ADR-0057](0057-a-machine-reaches-another-over-a-paired-link.md)), as an owed report or
notice is offered. That host adds it to its Manager's own inbox and judges it as a local
item. An item on the Project's own host is found by D1 as it reads now.

**D6. Each Project has a wake policy, on its Project record.** It is set through
`manager_set`, as every actor sets it:

- `routine`: `warm` (the default) or `next`;
- `quiet`: a `{from, to}` window in the host's time zone, or none (the default);
- `checkIn`: `off` (the default), `30m` or `2h`.

**D7. A Manager judges News by D4's one predicate.** A `decision` or `consequential` item
is urgent, a Run ending included; a `routine` or `try-it` item is routine. Warm means the
Manager's last turn ended less than 5 minutes ago, D4's one value. The judgement is made
only when the host learns something: it journals a News item, core reports the Manager's
turn ended ([ADR-draft-the-host-works-only-when-asked-or-told](draft-the-host-works-only-when-asked-or-told.md)
D13), an actor uses `manager_tell`, or the check-in fires. Nothing is polled (D1 and D14
there).

- An urgent item wakes the Manager now, or when its current turn ends.
- A routine item wakes it now only when the policy is `warm`, it is outside quiet hours,
  the Manager is idle and warm.
- Otherwise the item is **held**. A held item has no receipt for the Manager's
  conversation yet.

**D8. Every wake carries everything held.** A wake is one Delivery into the Manager's pane
holding every held item, bounded as a News batch is, with the count it left out, so
several events cost one turn. Its conversation is `manager:<project>`, with receipts of its
own (D2). Its items are recorded `read` for it when the Dispatcher confirms the turn
started, or `uncertain` as any News send is. The Manager's journal on the host records
each wake: when, what woke it, the items it carried and the Delivery. `manager_tell`
delivers an actor's words the same way, with everything held; with no words it is a wake.

**D9. Pause stops its wakes.** A paused Manager is delivered nothing and its check-in does
not fire. Its Project reads to Desktop as having no listening Manager, so its News goes to
the Flock chat until it is resumed.

**D10. The check-in is a Schedule whose occurrence wakes the Manager.** `manager_set` keeps
one [Schedule](0052-a-schedule-is-a-saved-start-its-host-fires.md) on the Project's host
for each Project with a check-in. Its occurrence starts no Run: it wakes that Manager with
what is held, or with a short look at its live Tasks when nothing is. It does nothing in
quiet hours. It is listed with the other Schedules, and its saved start keeps a Workflow
name so an older Desktop still decodes it. Turning the check-in off, or archiving the
Project, removes it.

**D11. An item reaches the host that keeps its Project.** A Task's Runs may run on another
Machine than the one that keeps its Project. When a host journals an item whose Project is
kept on another Machine, it offers the item to that Machine's host over the paired link
([ADR-0057](0057-a-machine-reaches-another-over-a-paired-link.md)), as an owed report or
notice is offered. That host adds it to its Manager's own inbox and judges it as a local
item. An item on the Project's own host is found by D1 as it reads now.

## Rejected

- **The owner stored on each item when it is written.** Old items would have none, and a
  moved Task's News would stay with the Project it left.
- **Desktop deriving the owner from its board.** A host-run Manager has to know the owner
  without asking a Desktop, so the derivation belongs to the host.
- **Every Project's News kept in the Flock chat too.** The overseer would hear what it
  cannot act on, and the human would read each item twice.
- **Routine News always waking a conversation.** A cold prompt cache makes a routine
  update cost a full re-read of the conversation.
- **A check-in inside the Manager's own session.** It would stop with the session and fire
  in quiet hours; a Schedule is listed, paused and kept by the host.
- **A hook in the harness that pulls News each turn.** Only some harnesses have one; News
  riding the wake's Delivery lets any harness in the chain be the Manager.
