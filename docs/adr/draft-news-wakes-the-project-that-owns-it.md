# News wakes the Project that owns it

**Status: accepted, to be built.** The ownership part of the design's A6. The
host-run Project Manager and its wake policy are left to a later ADR. Builds on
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
host-run Project Manager will build its wake policy on: urgent, routine batching, digests
and quiet hours, and waking a Manager without Desktop. Until then, the host wakes no Project Manager, so
while Desktop is closed no Project chat hears its Project's News. The listeners of D3 are
unchanged by this: a Herd's Native chat still hears its whole Herd, and in a running
Desktop an archived or unknown Project's items still go to the Flock chat. A Manager's escalations stay Proposals under Needs you. Escalation as News is
also left to a later decision.

## Rejected

- **The owner stored on each item when it is written.** Old items would have none, and a
  moved Task's News would stay with the Project it left.
- **Desktop deriving the owner from its board.** A host-run Manager has to know the owner
  without asking a Desktop, so the derivation belongs to the host.
- **Every Project's News kept in the Flock chat too.** The overseer would hear what it
  cannot act on, and the human would read each item twice.
- **Routine News always waking a conversation.** A cold prompt cache makes a routine
  update cost a full re-read of the conversation.
