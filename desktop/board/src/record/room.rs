//! The Task Room on a Task's Overview: its Threads beside its Decisions, spec revisions and
//! Run milestones as one timeline, each open Thread answered in place, and the Task chat's
//! agent questions held while the human types in it.

use super::Record;
use super::view::{quiet, section};
use crate::App;
use crate::board::new_request;
use crate::calls::{CallError, Stop};
use collie_desktop_protocol::generated::{
    OpenItem, TaskChatFlushSuccessItem, TaskRoomSuccess, TaskRoomSuccessEntrie,
    ThreadMessageMessageKind, ThreadReplyPayload, ThreadReplySuccess,
};
use rune::edit::TextEdit;
use rune::{El, col, row};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, TextArea};
use serde_json::json;
use std::collections::HashMap;

/// The timeline entries drawn, newest last.
const SHOWN: usize = 20;

#[derive(Default)]
pub struct Room {
    pub read: Option<Result<TaskRoomSuccess, String>>,
    /// The reply being written to each open Thread, by Thread.
    pub replies: HashMap<String, TextEdit>,
    replying: Option<String>,
    stop: Option<Stop>,
}

impl Room {
    pub(super) fn stop(&mut self) {
        if let Some(stop) = self.stop.take() {
            stop();
        }
    }
}

pub fn held_said(held: i64) -> String {
    if held == 1 {
        "1 agent question waiting".into()
    } else {
        format!("{held} agent questions waiting")
    }
}

impl App {
    /// Follows the open Task's Room: its host sends the whole Room, then each change to it.
    pub(super) fn follow_room(&mut self) {
        let (Some(core), Some(record)) = (self.core.clone(), self.record.open.as_mut()) else {
            return;
        };
        let Some(task) = record.task.clone().filter(|_| record.room.stop.is_none()) else {
            return;
        };
        let serial = record.serial;
        record.room.stop = Some(core.stream(
            "taskRoom",
            json!({"installation": record.installation, "task": task}),
            move |app: &mut App, read: Result<TaskRoomSuccess, CallError>| {
                if let Some(record) = app.record.open.as_mut().filter(|r| r.serial == serial) {
                    record.room.read = Some(read.map_err(|why| why.to_string()));
                }
            },
        ));
    }

    /// Answers an open Thread as the human, under a request of its own.
    pub fn reply_in_room(&mut self, thread: String) {
        let (Some(core), Some(record)) = (self.core.clone(), self.record.open.as_mut()) else {
            return;
        };
        let answer = record
            .room
            .replies
            .get(&thread)
            .map(|reply| reply.text.trim().to_string())
            .unwrap_or_default();
        if answer.is_empty() || record.room.replying.is_some() {
            return;
        }
        record.room.replying = Some(thread.clone());
        let serial = record.serial;
        core.request(
            "threadReply",
            ThreadReplyPayload {
                installation: record.installation.clone(),
                thread: thread.clone(),
                answer,
                request: new_request(),
            },
            move |app: &mut App, done: Result<ThreadReplySuccess, CallError>| {
                if let Some(record) = app.record.open.as_mut().filter(|r| r.serial == serial) {
                    record.room.replying = None;
                    if done.is_ok() {
                        record.room.replies.remove(&thread);
                    }
                }
                if let Err(why) = done {
                    app.warn(format!("The reply was not sent: {why}"));
                }
            },
        );
    }

    /// Types the agent questions held for a Task's chat into it now.
    pub fn let_in_task_chat(&mut self, installation: &str, task: &str) {
        let Some(core) = self.core.clone() else {
            return;
        };
        core.request(
            "taskChatFlush",
            json!({"installation": installation, "task": task}),
            |app: &mut App, done: Result<Vec<TaskChatFlushSuccessItem>, CallError>| {
                if let Err(why) = done {
                    app.warn(format!("The held agent questions were not let in: {why}"));
                }
            },
        );
    }

    /// Leases the host's Task chat focus while its chat takes the human's keys; the lease ends with the connection too.
    pub(crate) fn task_chat_keys(&mut self) {
        let now = self.keys_in_task_chat();
        if now == self.task_chat_typing {
            return;
        }
        self.task_chat_typing = now.clone();
        if let Some(stop) = self.task_chat_focus.take() {
            stop();
        }
        let (Some(core), Some((installation, task))) = (self.core.clone(), now) else {
            return;
        };
        self.task_chat_focus = Some(core.stream(
            "taskChatFocus",
            json!({"installation": installation, "task": task}),
            |app: &mut App, held: Result<bool, CallError>| {
                if let Err(why) = held {
                    app.warn(format!(
                        "The Task chat's host was not told of its focus: {why}"
                    ));
                }
            },
        ));
    }

    fn keys_in_task_chat(&self) -> Option<(String, String)> {
        if let Some(n) = self.popped_focus {
            let out = self.pop_outs.get(n)?.as_ref()?;
            return Some((out.installation.clone(), out.chat_task.clone()?));
        }
        let record = self.record.open.as_ref()?;
        let task = record.task.clone()?;
        let chat = self.chat_tab()?;
        let typing = match self.record_tab().as_str() {
            "terminal" => self.pane(self.focused_side())?.agent.as_deref() == Some(&chat.name),
            "plan" => {
                self.step_pane().as_deref() == Some(&chat.name)
                    && self.popped_at(&record.installation, &chat.name).is_none()
            }
            _ => false,
        };
        (typing
            && !self.window_blurred
            && !self.overlaid()
            && self.nav.page == crate::shell::Page::Board)
            .then(|| (record.installation.clone(), task))
    }
}

/// The badge that lets the held agent questions into the open record's Task chat.
pub(super) fn record_held_badge(app: &App, k: &Kit) -> Option<El> {
    let record = app.record.open.as_ref()?;
    held_badge(app, &record.installation, record.task.as_deref()?, k)
}

/// The badge that lets the held agent questions into a Task's chat, while any are held.
pub(super) fn held_badge(app: &App, installation: &str, task: &str, k: &Kit) -> Option<El> {
    let held = app
        .machines
        .iter()
        .filter(|m| m.machine.installation == installation)
        .flat_map(|m| &m.cards)
        .find(|card| card.id == task)?
        .chat
        .as_ref()?
        .held
        .filter(|held| *held > 0)?;
    let (installation, task) = (installation.to_string(), task.to_string());
    Some(
        Button::new(held_said(held))
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .help("Type them into the Task chat now")
            .on_press(move |app: &mut App| app.let_in_task_chat(&installation, &task))
            .build(k)
            .key("task-chat-held"),
    )
}

pub(super) fn section_of(record: &Record, k: &Kit) -> Option<El> {
    let room = match record.room.read.as_ref()? {
        Ok(room) => room,
        Err(why) => {
            return Some(section(
                "overview-room",
                "Task Room",
                k,
                [quiet(format!("The Task Room could not be read: {why}"), k)],
            ));
        }
    };
    if room.entries.is_empty() {
        return None;
    }
    let open = room
        .open
        .iter()
        .map(|thread| open_thread(record, thread, k));
    let skip = room.entries.len().saturating_sub(SHOWN);
    let timeline = room.entries[skip..].iter().map(|entry| {
        let (seq, said) = said_of(entry);
        quiet(said, k).key(format!("room-entry-{seq}"))
    });
    Some(section(
        "overview-room",
        "Task Room",
        k,
        open.chain(timeline).collect::<Vec<_>>(),
    ))
}

fn open_thread(record: &Record, thread: &OpenItem, k: &Kit) -> El {
    let id = thread.id.clone();
    let blank = TextEdit::default();
    let reply = record.room.replies.get(&id).unwrap_or(&blank);
    let asks = format!(
        "{} asks {}: {}",
        thread.asker, thread.owner, thread.question
    );
    let ready = !reply.text.trim().is_empty() && record.room.replying.is_none();
    let edited = id.clone();
    let sent = id.clone();
    col()
        .key(format!("room-thread-{id}"))
        .role("group")
        .label(
            thread
                .subject
                .clone()
                .unwrap_or_else(|| "Open Thread".into()),
        )
        .gap(6.0)
        .w_full()
        .child(super::view::markdown(&asks, k))
        .child(
            row()
                .gap(8.0)
                .center_y()
                .w_full()
                .child(
                    TextArea::new(reply)
                        .width(None)
                        .auto_grow(1, 6)
                        .label("Your answer")
                        .placeholder("Answer as yourself; the asker is woken with it")
                        .on_edit(move |app: &mut App| {
                            app.record
                                .open
                                .as_mut()
                                .expect("an open record")
                                .room
                                .replies
                                .entry(edited.clone())
                                .or_default()
                        })
                        .build(k)
                        .key(format!("room-answer-{id}"))
                        .grow(1.0),
                )
                .child(
                    Button::new("Reply")
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .disabled(!ready)
                        .on_press(move |app: &mut App| app.reply_in_room(sent.clone()))
                        .build(k)
                        .key(format!("room-reply-{id}")),
                ),
        )
}

fn said_of(entry: &TaskRoomSuccessEntrie) -> (i64, String) {
    match entry {
        TaskRoomSuccessEntrie::ThreadMessage(said) => {
            let verb = match said.message.kind {
                ThreadMessageMessageKind::Ask => "asked",
                ThreadMessageMessageKind::Reply => "answered",
                ThreadMessageMessageKind::Escalate => "escalated to",
                ThreadMessageMessageKind::Notify => "told",
            };
            (
                said.seq,
                format!(
                    "{} {verb} {}: {}",
                    said.message.from.name, said.message.to, said.message.body
                ),
            )
        }
        TaskRoomSuccessEntrie::Decision(decided) => (
            decided.seq,
            format!("{} decided: {}", decided.actor.by, decided.text),
        ),
        TaskRoomSuccessEntrie::SpecRevision(revised) => (
            revised.seq,
            format!("{} wrote spec revision {}", revised.actor, revised.revision),
        ),
        TaskRoomSuccessEntrie::RunMilestone(milestone) => (milestone.seq, milestone.text.clone()),
    }
}
