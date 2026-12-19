//! A Task's Overview: its goal and Done when from the current spec, how it stands, its open
//! decisions answered in place, the agents it can reach, its Runs and its Activity.

use super::Record;
use super::act::After;
use super::agents::agent_tabs;
use super::review::{Change, Recorded};
use super::runs::run_lines;
use super::view::{fold, quiet, recorded_at, section};
use super::when::{now, when_of};
use crate::App;
use crate::board::answers::{Now, Sitting, open_questions, source_of};
use crate::board::cards::{self, card_state_label};
use crate::board::model::Scope;
use crate::calls::{CallError, Failure};
use collie_desktop_protocol::generated::{
    ActPayloadAction, Activity, Agent, Artefact, ArtefactCollection, ArtefactsPayload, ChangeDid,
    ChangeRun, DetailMr, Forge, LinearProgressItemState, ManagerLogEntry, ManagerSuccess, MrState,
    Post, Question, Relation, Scope as ChatScope, ScopeKind, Task, TaskApproval,
    TaskChangesSuccess, TaskChatSuccess, TaskChatSuccessOpenedChat, TaskContextSuccess, TaskPost,
    TaskPostTag, TaskReview, TaskRun, TaskRunEvidence, TaskRunEvidencePayload, TaskRunsSuccess,
    Verification,
};
use rune::edit::TextEdit;
use rune::{El, Key, KeyEvent, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, TextArea};
use serde_json::json;
use std::collections::HashSet;

/// What the Overview keeps of its Task's context between reads.
#[derive(Default)]
pub struct Live {
    /// The Task's context mark the latest read was asked at.
    pub(super) asked: Option<f64>,
    reading: bool,
    /// Activity before the latest read's, oldest first, with how many remain before it.
    pub(super) earlier: Option<Activity>,
    paging: bool,
    /// The Task post being written.
    pub post: TextEdit,
    /// Manager log entry scope and id last asked for this Task's Manager merge receipt, and the entry if found.
    merge_entry_scope: Option<Scope>,
    merge_entry_asked: Option<String>,
    merge_entry_gen: u64,
    merge_entry: Option<ManagerLogEntry>,
}

impl App {
    /// The open record's Task as the Overview starts on it: its open decisions.
    pub(super) fn overview_opened(&mut self) {
        let Some(task) = self
            .task_of_record()
            .filter(|_| self.overview_of().is_some())
        else {
            return;
        };
        let open: Vec<_> = open_questions(task).into_iter().cloned().collect();
        let installation = self.record.open.as_ref().map(|r| r.installation.clone());
        let Some(installation) = installation else {
            return;
        };
        let sitting = Sitting::starts(&Now {
            installation: &installation,
            open: open.iter().collect(),
            answering: &self.board.answering,
        });
        if let Some(record) = &mut self.record.open {
            record.sitting = Some(sitting);
        }
        self.read_merge_entry();
        self.follow_room();
    }

    /// The Overview's decisions see the board and the answers as they now stand, and its
    /// context is read again where the board says it moved.
    pub(crate) fn overview_sees(&mut self) {
        if self.follows_context() {
            self.read_task_context();
        }
        self.read_merge_entry();
        let Some(installation) = self.overview_of().map(|r| r.installation.clone()) else {
            return;
        };
        let open: Vec<_> = self
            .task_of_record()
            .map(|task| open_questions(task).into_iter().cloned().collect())
            .unwrap_or_default();
        let answering = self.board.answering.clone();
        let Some(sitting) = self.record.open.as_mut().and_then(|r| r.sitting.as_mut()) else {
            return;
        };
        *sitting = sitting.sees(&Now {
            installation: &installation,
            open: open.iter().collect(),
            answering: &answering,
        });
    }

    /// Whether the tab shown draws the Task's context: Overview, and Review & test's criteria.
    fn follows_context(&self) -> bool {
        matches!(
            self.record_tab().as_str(),
            "overview" | "plan" | "review" | "diff"
        )
    }

    /// The open record, where it was opened through its Task.
    fn overview_of(&self) -> Option<&Record> {
        self.record.open.as_ref().filter(|r| r.task.is_some())
    }

    /// Reads the Task's spec and Activity from its host, once per opening and again each time
    /// the board's mark of them moves; one read at a time, so replies cannot cross.
    pub(super) fn read_task_context(&mut self) {
        let mark = self
            .task_of_record()
            .and_then(|task| task.context_seq)
            .unwrap_or(0.0);
        let Some(record) = self.overview_of() else {
            return;
        };
        if record.live.reading || (record.context.is_some() && record.live.asked == Some(mark)) {
            return;
        }
        let (Some(core), Some(task)) = (self.core.clone(), record.task.clone()) else {
            return;
        };
        let serial = record.serial;
        let installation = record.installation.clone();
        if let Some(record) = &mut self.record.open {
            record.live.asked = Some(mark);
            record.live.reading = true;
        }
        core.request(
            "taskContext",
            json!({"installation": installation, "task": task}),
            move |app: &mut App, read: Result<Option<TaskContextSuccess>, CallError>| {
                let Some(record) = app.record.open.as_mut().filter(|r| r.serial == serial) else {
                    return;
                };
                record.live.reading = false;
                // A failed read again leaves what was read shown.
                let shown = matches!(record.context, Some(Ok(_)));
                match read {
                    Ok(read) => {
                        let was = read_of(record).map(|c| c.activity.posts.clone());
                        let kept = record.live.earlier.take().map(|mut earlier| {
                            earlier.posts.extend(was.unwrap_or_default());
                            earlier
                        });
                        record.live.earlier = joined(kept, read.as_ref());
                        record.context = Some(Ok(read));
                    }
                    Err(failed) if !shown => record.context = Some(Err(failed.0)),
                    Err(_) => {}
                }
                if app.follows_context() {
                    app.read_task_context();
                }
            },
        );
    }

    /// Reads the page of Activity before the first entry shown.
    pub fn read_earlier(&mut self) {
        let Some(record) = self.overview_of().filter(|r| !r.live.paging) else {
            return;
        };
        let (Some(core), Some(task)) = (self.core.clone(), record.task.clone()) else {
            return;
        };
        let Some(first) = posts_of(record).first().map(|post| post.seq as i64) else {
            return;
        };
        let serial = record.serial;
        let installation = record.installation.clone();
        if let Some(record) = &mut self.record.open {
            record.live.paging = true;
        }
        core.request(
            "taskContext",
            json!({"installation": installation, "task": task, "before": first}),
            move |app: &mut App, read: Result<Option<TaskContextSuccess>, CallError>| {
                let Some(record) = app.record.open.as_mut().filter(|r| r.serial == serial) else {
                    return;
                };
                record.live.paging = false;
                match read {
                    Ok(Some(read)) => {
                        let mut posts = read.activity.posts;
                        posts.extend(
                            record
                                .live
                                .earlier
                                .take()
                                .map(|e| e.posts)
                                .unwrap_or_default(),
                        );
                        record.live.earlier = Some(Activity {
                            posts,
                            older: read.activity.older,
                        });
                    }
                    Ok(None) => {}
                    Err(failed) => {
                        app.record.notice = Some(super::act::Notice {
                            said: format!("Earlier Activity could not be read: {}", failed.0),
                            failed: true,
                            again: None,
                        })
                    }
                }
            },
        );
    }

    /// Reads the Task's Runs once per opening and follows evidence for the pages shown.
    pub(super) fn read_task_runs(&mut self) {
        let Some(record) = self.overview_of() else {
            return;
        };
        if let Some(read) = &record.runs {
            if let Ok(Some(page)) = read
                && record.evidence_follows.is_empty()
            {
                self.follow_run_evidence(page.runs.iter().map(|one| one.run.clone()).collect());
            }
            return;
        }
        let (Some(core), Some(task)) = (self.core.clone(), record.task.clone()) else {
            return;
        };
        let serial = record.serial;
        core.request(
            "taskRuns",
            json!({"installation": record.installation, "task": task}),
            move |app: &mut App, read: Result<Option<TaskRunsSuccess>, CallError>| {
                if let Some(record) = app
                    .record
                    .open
                    .as_mut()
                    .filter(|r| r.serial == serial && r.runs.is_none())
                {
                    record.runs = Some(read.map_err(|failed| failed.0));
                    app.read_task_runs();
                    app.page_to_runs_shown();
                }
            },
        );
    }

    /// Reads the Task's merge requests and review reports from its host, once per opening.
    pub(super) fn read_task_changes(&mut self) {
        let Some(record) = self
            .overview_of()
            .filter(|r| r.changes.is_none() && !r.run.is_empty())
        else {
            return;
        };
        let (Some(core), Some(task)) = (self.core.clone(), record.task.clone()) else {
            return;
        };
        let serial = record.serial;
        core.request(
            "taskChanges",
            json!({"installation": record.installation, "task": task}),
            move |app: &mut App, read: Result<Option<TaskChangesSuccess>, CallError>| {
                if let Some(record) = app.record.open.as_mut().filter(|r| r.serial == serial) {
                    record.changes = Some(read.map_err(|failed| failed.0));
                    app.page_to_runs_shown();
                }
            },
        );
    }

    /// Reads the Task's changes and reviews again, and nothing else the Overview shows.
    pub fn retry_task_changes(&mut self) {
        if let Some(record) = &mut self.record.open {
            record.changes = None;
        }
        self.read_task_changes();
    }

    /// Opens `run` of the Task on `tab` on its own Machine; Back returns here and focuses
    /// `from`.
    pub fn open_from_overview(
        &mut self,
        installation: String,
        run: String,
        tab: &str,
        from: String,
    ) {
        self.enter_from_overview(installation, run, tab, from);
    }

    /// Opens a finding from the Overview where its reviewer recorded it; Back returns to it
    /// there.
    pub fn open_overview_finding(
        &mut self,
        installation: String,
        run: String,
        from: String,
        change: Change,
        recorded: Recorded,
    ) {
        if self.enter_from_overview(installation, run, "review", from) {
            self.show_finding(change, recorded);
        }
    }

    fn enter_from_overview(
        &mut self,
        installation: String,
        run: String,
        tab: &str,
        from: String,
    ) -> bool {
        let machine = machine_of(self, &installation);
        let Some((_, _, task, kept)) = self.leave(Some(from)) else {
            return false;
        };
        self.open_record_in(installation, run, machine, Some(task), Some(tab), kept);
        true
    }

    /// Reads the Task's Runs again, and nothing else the Overview shows.
    pub fn retry_task_runs(&mut self) {
        if let Some(record) = &mut self.record.open {
            record.stop_evidence();
            record.runs = None;
        }
        self.read_task_runs();
    }

    /// The Task's next page of Runs, older than those shown.
    pub fn older_task_runs(&mut self) {
        let Some(record) = self.overview_of() else {
            return;
        };
        let Some(Ok(Some(shown))) = &record.runs else {
            return;
        };
        let (Some(core), Some(task), Some(last)) =
            (self.core.clone(), record.task.clone(), shown.runs.last())
        else {
            return;
        };
        let serial = record.serial;
        let before = last.run.clone();
        core.request(
            "taskRuns",
            json!({"installation": record.installation, "task": task, "before": before}),
            move |app: &mut App, read: Result<Option<TaskRunsSuccess>, CallError>| {
                let Some(record) = app.record.open.as_mut().filter(|r| r.serial == serial) else {
                    return;
                };
                match (read, &mut record.runs) {
                    (Ok(Some(more)), Some(Ok(Some(shown))))
                        if shown.runs.last().is_some_and(|one| one.run == before) =>
                    {
                        let runs: Vec<String> =
                            more.runs.iter().map(|one| one.run.clone()).collect();
                        let paged = !runs.is_empty();
                        shown.runs.extend(more.runs);
                        shown.older = more.older;
                        app.follow_run_evidence(runs);
                        if paged {
                            app.page_to_runs_shown();
                        }
                    }
                    (Ok(_), _) => {}
                    (Err(failed), _) => app.warn(failed.0),
                }
            },
        );
    }

    fn follow_run_evidence(&mut self, runs: Vec<String>) {
        let (Some(core), Some(record)) = (self.core.clone(), self.record.open.as_mut()) else {
            return;
        };
        let serial = record.serial;
        for page in runs.chunks(100) {
            let stop = core.stream(
                "taskRunEvidence",
                TaskRunEvidencePayload {
                    installation: record.installation.clone(),
                    runs: page.to_vec(),
                },
                move |app: &mut App, read: Result<Vec<TaskRunEvidence>, CallError>| {
                    let (Ok(updates), Some(Ok(Some(shown)))) = (
                        read,
                        app.record
                            .open
                            .as_mut()
                            .filter(|r| r.serial == serial)
                            .and_then(|r| r.runs.as_mut()),
                    ) else {
                        return;
                    };
                    for update in updates {
                        if let Some(one) = shown.runs.iter_mut().find(|one| one.run == update.run) {
                            one.evidence = update.evidence;
                            one.unavailable = None;
                        }
                    }
                },
            );
            record.evidence_follows.push(stop);
        }
    }

    /// Reads one Run's evidence again from its own host, leaving the other Runs as read.
    pub fn retry_run_evidence(&mut self, installation: String, run: String) {
        let (Some(core), Some(record)) = (self.core.clone(), self.overview_of()) else {
            return;
        };
        let serial = record.serial;
        let asked = run.clone();
        core.request(
            "artefacts",
            ArtefactsPayload {
                installation,
                run_id: Some(Some(run)),
                project: None,
                refresh: Some(Some(true)),
            },
            move |app: &mut App, read: Result<ArtefactCollection, CallError>| {
                let Some(Some(Ok(Some(shown)))) = app
                    .record
                    .open
                    .as_mut()
                    .filter(|r| r.serial == serial)
                    .map(|r| &mut r.runs)
                else {
                    return;
                };
                let Some(one) = shown.runs.iter_mut().find(|one| one.run == asked) else {
                    return;
                };
                match read {
                    Ok(read) => {
                        one.evidence = read
                            .items
                            .into_iter()
                            .filter(|item| !NOT_EVIDENCE.contains(&item.role.as_str()))
                            .collect();
                        one.unavailable = None;
                    }
                    Err(failed) => one.unavailable = Some(failed.0),
                }
            },
        );
    }

    /// Opens an evidence item in its own Run's record, on Artefacts with it chosen at
    /// `revision`; Back returns here and focuses `from`.
    pub fn open_evidence(
        &mut self,
        installation: String,
        run: String,
        id: String,
        revision: i64,
        from: String,
    ) {
        let machine = machine_of(self, &installation);
        let Some((_, _, task, kept)) = self.leave(Some(from)) else {
            return;
        };
        let kept = super::Kept {
            selected: Some((id, revision)),
            ..kept
        };
        self.open_record_in(
            installation,
            run,
            machine,
            Some(task),
            Some("artefacts"),
            kept,
        );
    }

    /// Posts the composer's words to the Task; they stay until its host has taken them.
    pub fn post_to_task(&mut self) {
        let Some(record) = self.overview_of().filter(|_| !self.record.sending) else {
            return;
        };
        let text = record.live.post.text.trim().to_string();
        let Some(task) = record.task.clone().filter(|_| !text.is_empty()) else {
            return;
        };
        let installation = record.installation.clone();
        let action = ActPayloadAction::TaskPost(TaskPost {
            tag: TaskPostTag::TaskPost,
            task,
            text: text.clone(),
        });
        self.act_in_record(installation, action, After::Posted(text));
    }

    /// Pages older Runs in until the open one and every Run the Changes panel names are listed,
    /// so the open line can be expanded and each contributor's Disposition is known.
    fn page_to_runs_shown(&mut self) {
        let unlisted = self.overview_of().is_some_and(|record| {
            let Some(Ok(Some(page))) = &record.runs else {
                return false;
            };
            let listed = |run: &String| page.runs.iter().any(|one| &one.run == run);
            let contributors = match &record.changes {
                Some(Ok(Some(read))) => read
                    .changes
                    .iter()
                    .flat_map(|change| {
                        let runs = change.runs.iter().map(|one| (&one.installation, &one.run));
                        let pushers = change.pushers.iter().flatten();
                        runs.chain(pushers.map(|one| (&one.installation, &one.run)))
                    })
                    .filter(|(installation, _)| **installation == record.installation)
                    .map(|(_, run)| run)
                    .collect(),
                _ => Vec::new(),
            };
            page.older > 0.0
                && (!listed(&record.run) || contributors.into_iter().any(|run| !listed(run)))
        });
        if unlisted {
            self.older_task_runs();
        }
    }

    /// Opens on Flow the Run a hand-over names: in place where the Task's page lists it, else
    /// afresh on its own Machine under the Task its board names.
    pub fn follow_hand_over(&mut self, run: String, on: Option<String>) {
        let Some(record) = self.record.open.as_ref() else {
            return;
        };
        let listed = matches!(&record.runs, Some(Ok(Some(page)))
            if on.is_none() && page.runs.iter().any(|one| one.run == run));
        if listed {
            return self.choose_run(run);
        }
        let installation = match &on {
            Some(name) => self
                .machines
                .iter()
                .find(|m| &m.machine.name == name)
                .map(|m| m.machine.installation.clone()),
            None => Some(record.installation.clone()),
        };
        let Some(installation) = installation else {
            return self.warn(format!(
                "{} is not reached from here",
                on.unwrap_or_default()
            ));
        };
        let machine = machine_of(self, &installation);
        if self.leave(None).is_none() {
            return;
        }
        self.open_record_in(
            installation,
            run,
            machine,
            None,
            Some("flow"),
            super::Kept::default(),
        );
        let task = self.task_of_record().map(|task| task.id.clone());
        if let Some(record) = &mut self.record.open {
            record.task = task;
        }
    }

    /// Shows `run` of the Task: its record on the tab shown, or on Summary from the Overview.
    pub fn choose_run(&mut self, run: String) {
        let tab = match self.record_tab() {
            shown if shown == "overview" => "summary".to_string(),
            shown => shown,
        };
        if self.record.open.as_ref().is_some_and(|r| r.run == run) {
            self.show_tab(&tab);
        } else {
            self.open_in_task(run, &tab);
        }
    }

    /// Opens `agent`'s pane, whichever of the Task's Runs it works for.
    pub fn reach_agent(&mut self, agent: String) {
        let control = format!("overview-agent-{agent}");
        if let Some(record) = &mut self.record.open {
            record.picked = Some(agent);
        }
        if self.record_tab() == "terminal" {
            self.reconnect();
        } else {
            self.open_terminal_from(&control);
        }
    }

    /// Shows the Task's own chat beside its record: a fresh agent seeded from its Task context.
    pub fn chat_about_task(&mut self) {
        let Some(record) = self.overview_of() else {
            return;
        };
        let (Some(id), installation) = (record.task.clone(), record.installation.clone()) else {
            return;
        };
        let name = self
            .task_of_record()
            .map(|task| task.name.clone())
            .or_else(|| label_read(record));
        let Some(core) = self.core.clone() else {
            return self.draw_task_chat(installation, id, name);
        };
        core.request(
            "taskChat",
            json!({"installation": installation, "task": id}),
            move |app: &mut App, answer: Result<TaskChatSuccess, CallError>| match answer {
                Ok(TaskChatSuccess::Opened(opened)) => {
                    app.task_chat_opened(installation, id, opened.chat)
                }
                Ok(TaskChatSuccess::NotOffered(_)) if app.on_task(&installation, &id) => {
                    app.sending = None;
                    app.draw_task_chat(installation, id, name)
                }
                Ok(TaskChatSuccess::NotOffered(_)) => app.sending = None,
                Err(why) => {
                    app.sending = None;
                    app.warn(format!("The Task chat did not open: {why}"))
                }
            },
        );
    }

    /// Shows the host's Task chat first in the Terminal tab, while its Task's record is open.
    fn task_chat_opened(
        &mut self,
        installation: String,
        task: String,
        chat: TaskChatSuccessOpenedChat,
    ) {
        let terminal = chat.terminal.clone();
        self.hold_task_chat(installation.clone(), task.clone(), chat);
        let Some(record) =
            self.record.open.as_mut().filter(|r| {
                r.installation == installation && r.task.as_deref() == Some(task.as_str())
            })
        else {
            self.sending = None;
            return;
        };
        if self.terminal.is_none() {
            record.picked = Some(terminal.clone());
        }
        self.open_terminal_from("overview-chat");
        self.pick_agent(terminal);
    }

    /// Keeps the host's answer until the board carries that chat itself.
    pub(crate) fn hold_task_chat(
        &mut self,
        installation: String,
        task: String,
        chat: TaskChatSuccessOpenedChat,
    ) {
        if !self.serves_task_chat(&installation, &task) {
            self.task_chats.insert((installation, task), chat);
        }
    }

    pub(crate) fn on_task(&self, installation: &str, task: &str) -> bool {
        self.record
            .open
            .as_ref()
            .is_some_and(|r| r.installation == installation && r.task.as_deref() == Some(task))
    }

    fn serves_task_chat(&self, installation: &str, task: &str) -> bool {
        self.machines
            .iter()
            .filter(|m| m.machine.installation == installation)
            .flat_map(|m| &m.cards)
            .any(|card| card.id == task && card.chat.is_some())
    }

    /// Forgets each held `task_chat` answer once the board carries that chat, so the board
    /// alone says when it ends.
    pub(crate) fn settle_task_chats(&mut self) {
        let held: Vec<_> = self.task_chats.keys().cloned().collect();
        for key in held {
            if self.serves_task_chat(&key.0, &key.1) {
                self.task_chats.remove(&key);
            }
        }
    }

    /// Today's Desktop-drawn Task chat, for a host that does not start one itself.
    pub(crate) fn draw_task_chat(
        &mut self,
        installation: String,
        id: String,
        name: Option<String>,
    ) {
        let scope = ChatScope {
            installation,
            id,
            kind: Some(ScopeKind::Task),
        };
        collie_desktop_chat::chat::scope_to(self, Some(scope), name);
        // D10: each open is a fresh agent; the Task notes carry what was said.
        collie_desktop_chat::chat::reopen(self, None);
        if self.chat.popped || !self.nav.chat.is_open() {
            self.toggle_chat();
        }
    }

    /// A queued Task's first Run, chosen in its start dialog.
    pub fn start_from_overview(&mut self) {
        let key = self.record.open.as_ref().and_then(|record| {
            let task = record.task.as_deref()?;
            self.placed_at(&record.machine, task).map(|p| p.key)
        });
        if let Some(key) = key {
            self.open_queued(&key);
        }
    }

    fn read_merge_entry(&mut self) {
        let Some(record) = self.overview_of() else {
            return;
        };
        let Some(task) = self.task_of_record() else {
            return;
        };
        let Some(target) = task.target.as_ref().filter(|t| t.reverted.is_none()) else {
            return;
        };
        let Some(merge) = &target.merge else {
            return;
        };
        let Some(project) = task.project_id.clone().flatten() else {
            return;
        };
        let scope = Scope {
            installation: project.installation,
            id: project.id,
        };
        let entry_id = merge.entry.clone();
        if record.live.merge_entry_scope.as_ref() == Some(&scope)
            && record
                .live
                .merge_entry
                .as_ref()
                .is_some_and(|e| e.id == entry_id)
        {
            return;
        }
        if self.pages.manager.project.as_ref() == Some(&scope)
            && let Some(found) = self
                .pages
                .manager
                .log_entries
                .iter()
                .find(|e| e.id == entry_id)
                .cloned()
        {
            if let Some(record) = &mut self.record.open {
                record.live.merge_entry_scope = Some(scope);
                record.live.merge_entry_asked = Some(entry_id);
                record.live.merge_entry = Some(found);
            }
            return;
        }
        if record.live.merge_entry_scope.as_ref() == Some(&scope)
            && record.live.merge_entry_asked.as_deref() == Some(entry_id.as_str())
        {
            return;
        }
        self.fetch_merge_entry(scope, entry_id);
    }

    pub(crate) fn refresh_merge_entry(
        &mut self,
        installation: &str,
        project: Option<&str>,
        entry: Option<&str>,
    ) -> bool {
        let Some(task) = self.task_of_record() else {
            return false;
        };
        let Some(target) = task.target.as_ref().filter(|t| t.reverted.is_none()) else {
            return false;
        };
        let Some(merge) = &target.merge else {
            return false;
        };
        let Some(home) = task.project_id.clone().flatten() else {
            return false;
        };
        if home.installation != installation
            || project.is_some_and(|pid| pid != home.id)
            || entry.is_some_and(|eid| eid != merge.entry)
        {
            return false;
        }
        let scope = Scope {
            installation: home.installation,
            id: home.id,
        };
        let entry_id = merge.entry.clone();
        self.fetch_merge_entry(scope, entry_id);
        true
    }

    pub(crate) fn sync_merge_entry_from_log(&mut self, scope: &Scope, entries: &[ManagerLogEntry]) {
        let Some(entry_id) = self.task_of_record().and_then(|task| {
            let home = task.project_id.as_ref()?.as_ref()?;
            if home.installation != scope.installation || home.id != scope.id {
                return None;
            }
            Some(task.target.as_ref()?.merge.as_ref()?.entry.clone())
        }) else {
            return;
        };
        let Some(found) = entries.iter().find(|e| e.id == entry_id).cloned() else {
            return;
        };
        if let Some(record) = &mut self.record.open {
            record.live.merge_entry_scope = Some(scope.clone());
            record.live.merge_entry_asked = Some(entry_id);
            record.live.merge_entry = Some(found);
        }
    }

    fn fetch_merge_entry(&mut self, scope: Scope, entry_id: String) {
        let Some(record) = self.record.open.as_mut() else {
            return;
        };
        let serial = record.serial;
        record.live.merge_entry_gen += 1;
        let generation = record.live.merge_entry_gen;
        record.live.merge_entry_scope = Some(scope.clone());
        record.live.merge_entry_asked = Some(entry_id.clone());
        self.fetch_merge_entry_page(serial, generation, scope, entry_id, None, HashSet::new());
    }

    fn fetch_merge_entry_page(
        &mut self,
        serial: u64,
        generation: u64,
        scope: Scope,
        entry_id: String,
        before: Option<String>,
        mut seen: HashSet<String>,
    ) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let payload = match before {
            Some(cursor) => json!({
                "installation": scope.installation,
                "project": scope.id,
                "before": cursor,
            }),
            None => json!({
                "installation": scope.installation,
                "project": scope.id,
            }),
        };
        core.request_refusable(
            "manager",
            payload,
            move |app: &mut App, read: Result<ManagerSuccess, Failure>| {
                let stale = app
                    .record
                    .open
                    .as_ref()
                    .is_none_or(|r| r.serial != serial || r.live.merge_entry_gen != generation);
                if stale {
                    return;
                }
                let Ok(read) = read else {
                    return;
                };
                let Some(log) = read.log else {
                    return;
                };
                if let Some(found) = log.entries.into_iter().find(|e| e.id == entry_id) {
                    if let Some(record) = &mut app.record.open {
                        record.live.merge_entry_scope = Some(scope.clone());
                        record.live.merge_entry = Some(found.clone());
                    }
                    if app.pages.manager.project.as_ref() == Some(&scope)
                        && let Some(slot) = app
                            .pages
                            .manager
                            .log_entries
                            .iter_mut()
                            .find(|e| e.id == found.id)
                    {
                        *slot = found;
                    }
                    return;
                }
                if let Some(next) = log.next.filter(|s| !s.is_empty())
                    && seen.insert(next.clone())
                {
                    app.fetch_merge_entry_page(
                        serial,
                        generation,
                        scope,
                        entry_id,
                        Some(next),
                        seen,
                    );
                }
            },
        );
    }

    pub fn shared_branches_of_task(&mut self, tx: &mut Tx) {
        let Some(home) = self
            .task_of_record()
            .and_then(|task| task.project_id.clone().flatten())
        else {
            return;
        };
        self.open_scope(
            Some(Scope {
                installation: home.installation,
                id: home.id,
            }),
            tx,
        );
        self.open_page(crate::shell::Page::SharedBranches);
    }

    pub fn manager_log_of_task(&mut self, tx: &mut Tx) {
        let Some(home) = self
            .task_of_record()
            .and_then(|task| task.project_id.clone().flatten())
        else {
            return;
        };
        self.open_scope(
            Some(Scope {
                installation: home.installation,
                id: home.id,
            }),
            tx,
        );
        self.pages.manager.tab = crate::pages::manager::Tab::Log;
        self.open_page(crate::shell::Page::Manager);
    }

    pub fn ask_revert_merge(
        &mut self,
        installation: String,
        project: String,
        entry: String,
        mr: String,
        branch: String,
    ) {
        self.board.dialog = Some(crate::board::Dialog::RevertMerge {
            installation,
            project,
            entry,
            mr,
            branch,
        });
    }

    // WARNING: read as it is pressed, so a Task moved since the Overview opened goes to its new home.
    pub fn guidance_of_task(&mut self, tx: &mut Tx) {
        let Some(home) = self
            .task_of_record()
            .and_then(|task| task.project_id.clone().flatten())
        else {
            return;
        };
        self.open_guidance(
            Scope {
                installation: home.installation,
                id: home.id,
            },
            tx,
        );
    }

    /// The open record's Task as the breadcrumb names it, under its Project where the board
    /// knows one.
    pub fn record_crumbs(&self) -> Option<(Option<(String, Scope)>, String)> {
        let task = self.task_of_record();
        let archived = self.record_archived();
        let name = match (task, archived) {
            (Some(task), _) => task.name.clone(),
            (None, Some(archived)) => archived.label.clone(),
            (None, None) => label_read(self.record.open.as_ref()?)?,
        };
        Some((task.and_then(|task| project_of(self, task)), name))
    }
}

/// Roles a Run was given rather than produced, as the host leaves them out of its evidence.
const NOT_EVIDENCE: [&str; 2] = ["input", "handoff"];

/// The Machine that holds `installation`, as the board names it.
pub(super) fn machine_of(app: &App, installation: &str) -> String {
    crate::board::model::shown_names(&app.machines)
        .remove(installation)
        .or_else(|| app.record.open.as_ref().map(|r| r.machine.clone()))
        .unwrap_or_else(|| installation.to_string())
}

/// The Task's Project as the breadcrumb names it, and the scope that opens its board.
fn project_of(app: &App, task: &Task) -> Option<(String, Scope)> {
    let id = task.project_id.clone().flatten()?;
    let name = app
        .machines
        .iter()
        .filter(|m| m.machine.installation == id.installation)
        .flat_map(|m| &m.projects)
        .find(|p| p.id == id.id)?
        .name
        .clone();
    Some((
        name,
        Scope {
            installation: id.installation,
            id: id.id,
        },
    ))
}

/// The Task's label from what its host said of it, for a Task the board no longer lists.
fn label_read(record: &Record) -> Option<String> {
    record.task.as_ref()?;
    match &record.context {
        Some(Ok(Some(read))) => Some(read.label.clone()),
        _ => None,
    }
}

pub(super) fn overview_tab(app: &App, record: &Record, k: &Kit) -> El {
    let task = app.task_of_record();
    let read = record.context.as_ref();
    let context = read.and_then(|r| r.as_ref().ok()).and_then(Option::as_ref);
    let current = context.and_then(|c| c.current.as_ref());
    let goal = current
        .map(|spec| spec.objective.clone())
        .filter(|goal| !goal.trim().is_empty())
        .or_else(|| context.and_then(|c| c.instruction.clone()))
        .or_else(|| {
            task.filter(|t| t.queued == Some(true))
                .map(|t| t.sentence.clone())
        });
    let mut said = Vec::new();
    match (goal, read) {
        (Some(goal), _) => said.push(super::view::markdown(&goal, k).key("overview-objective")),
        (None, None) => said.push(quiet("Reading the Task's goal…", k).key("overview-reading")),
        (None, Some(Err(why))) => {
            said.push(quiet(format!("Its goal could not be read: {why}"), k).key("overview-unread"))
        }
        (None, Some(Ok(_))) => said.push(quiet("This Task records no goal.", k)),
    }
    if let Some(done) = current.and_then(|spec| spec.done.clone()) {
        said.push(
            col()
                .key("overview-done")
                .gap(4.0)
                .w_full()
                .child(super::view::heading("Done when", k))
                .child(super::view::markdown(&done, k)),
        );
    }
    let mut sections = Vec::new();
    sections.extend(decisions(app, record, k));
    sections.extend(super::room::section_of(record, k));
    sections.extend(task.and_then(|task| approval_wait(task, k)));
    sections.extend(task.and_then(|task| merge_receipt(app, record, task, k)));
    sections.extend(task.map(|task| standing(record, task, k)));
    sections.extend(changes(app, record, k));
    sections.push(section("overview-goal", "Goal", k, said));
    sections.extend(linear(record, task, k));

    if task.is_some_and(|task| task.project_id.clone().flatten().is_some()) {
        sections.push(
            Button::new("Project guidance")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .help("Open the guidance of the Project this Task is in")
                .on_press_tx(|app: &mut App, tx| app.guidance_of_task(tx))
                .build(k)
                .key("overview-guidance"),
        );
    }
    if record.run.is_empty() && task.is_some_and(|t| t.queued == Some(true)) {
        sections.push(section(
            "overview-start",
            "Runs",
            k,
            [
                quiet("No Run has started on this Task yet.", k),
                Button::new("Start a Run…")
                    .variant(ButtonVariant::Contrast)
                    .on_press(App::start_from_overview)
                    .build(k)
                    .key("overview-start-run"),
            ],
        ));
    }
    sections.extend(reviews(app, record, k));
    sections.extend(evidence(app, record, k));
    if record.detail().is_some() {
        sections.push(fold(
            app,
            k,
            "fold-summary",
            "summary",
            "Summary".into(),
            || super::view::summary_tab(app, record, k),
        ));
    }
    if let Some(activity) = activity(record, task, app.record_archived().is_some(), k) {
        sections.push(fold(
            app,
            k,
            "fold-activity",
            "activity",
            "Activity".into(),
            || activity,
        ));
    }
    let live = task.map_or(0, |task| live_agents(task).len());
    let chat = match live {
        0 => "Task chat".to_string(),
        1 => "Task chat and 1 agent".to_string(),
        n => format!("Task chat and {n} agents"),
    };
    sections.push(fold(app, k, "fold-agents", "agents", chat, || {
        // Also for a Task the board no longer lists: why it was done is asked after.
        col()
            .gap(10.0)
            .w_full()
            .child(
                Button::new("Chat about this Task")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .on_press(App::chat_about_task)
                    .build(k)
                    .key("overview-chat"),
            )
            .children(record.task.is_some().then(|| {
                Button::new("Send to…")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .help("Type this Task's reference into a terminal")
                    .on_press(App::send_record_to)
                    .build(k)
                    .key("overview-send-to")
            }))
            .children(task.and_then(|task| agents(task, k)))
    }));
    sections.extend(runs(app, record, task, k));
    super::view::ruled(
        col().key("overview").w_full().max_w(super::view::READING_W),
        sections,
        k,
    )
}

fn forge_said(forge: &Forge) -> &'static str {
    match forge {
        Forge::Github => "GitHub",
        Forge::Gitlab => "GitLab",
    }
}

fn approval_approvers(approval: &TaskApproval) -> Option<String> {
    let unmet: Vec<_> = approval
        .rules
        .iter()
        .filter(|r| r.required > r.given)
        .collect();
    let rules: Vec<_> = if unmet.is_empty() {
        approval.rules.iter().collect()
    } else {
        unmet
    };
    let mut names: Vec<String> = Vec::new();
    for rule in rules {
        if let Some(who) = &rule.who {
            for one in who {
                if !names.contains(&one.name) {
                    names.push(one.name.clone());
                }
            }
        }
    }
    (!names.is_empty()).then(|| names.join(", "))
}

fn approval_wait(task: &Task, k: &Kit) -> Option<El> {
    let approval = cards::active_approval(task)?;
    let forge = forge_said(&approval.forge);
    let mr = cards::mr_tag(&approval.mr);
    let count = cards::approval_count_said(approval);
    let mine = approval.mine == Some(true);
    let title = cards::approval_wait_label(approval);
    let who = approval_approvers(approval);
    let body = match (who.as_deref(), approval.mine) {
        (Some(names), Some(_)) => format!(
            "Waits for {count} on {mr} from {names}, as {forge} requires for {}. Collie adds none of its own.",
            approval.branch
        ),
        (Some(names), None) => format!(
            "Waits for {count} on {mr} from {names}, as {forge} requires for {}. {forge} does not say who may approve this merge request. Collie adds none of its own.",
            approval.branch
        ),
        (None, _) => format!(
            "Waits for {count} on {mr}, as {forge} requires for {}. {forge} does not say who may approve this merge request. Collie adds none of its own.",
            approval.branch
        ),
    };
    let open = cards::mr_url(&approval.mr).map(|url| {
        let label = if mine {
            format!("Open {mr} to approve")
        } else {
            format!("Open {mr}")
        };
        Button::new(label)
            .variant(if mine {
                ButtonVariant::Contrast
            } else {
                ButtonVariant::Outline
            })
            .control_size(ControlSize::Small)
            .on_press(move |app: &mut App| app.open_link(url.clone()))
            .build(k)
            .key("overview-approval-open")
    });
    let mut card = col()
        .key("overview-approval")
        .role("region")
        .label(title.clone())
        .gap(8.0)
        .padding(14.0)
        .w_full()
        .radius(k.radius.lg)
        .fill(if mine { k.c.warning.bg } else { k.c.layer_02 })
        .border(
            1.0,
            if mine {
                k.c.warning.border
            } else {
                k.c.border_weak
            },
        )
        .child(text(title).font(k.ty.text_small_medium).color(if mine {
            k.c.warning.fg
        } else {
            k.c.text_strong
        }))
        .child(
            text(body)
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .wrap()
                .w_full(),
        );
    if let Some(open) = open {
        card = card.child(row().gap(8.0).wrap().child(open));
    }
    Some(card)
}

fn merge_mr_tag(task: &Task, log_entry: Option<&ManagerLogEntry>) -> String {
    if let Some(first) = log_entry
        .and_then(|e| e.evidence.first())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        return cards::mr_tag(first);
    }
    if let Some(mrs) = &task.mrs
        && let Some(merged) = mrs.iter().rev().find(|m| m.state == Some(MrState::Merged))
    {
        return cards::mr_tag(&merged.mr);
    }
    if let Some(raw) = task.mr.as_deref() {
        return cards::mr_tag(raw);
    }
    if let Some(mrs) = &task.mrs
        && let Some(first) = mrs.first()
    {
        return cards::mr_tag(&first.mr);
    }
    "the merge request".into()
}

fn default_branch_for(app: &App, task: &Task, branch: &str) -> String {
    let Some(project) = task.project_id.clone().flatten() else {
        return "the default branch".into();
    };
    let scope = Scope {
        installation: project.installation,
        id: project.id,
    };
    if app.pages.shared.project.as_ref() == Some(&scope)
        && let Some(read) = &app.pages.shared.read
        && let Some(one) = read.branches.iter().find(|one| one.branch == branch)
    {
        return one.target.clone();
    }
    "the default branch".into()
}

fn merge_receipt(app: &App, record: &Record, task: &Task, k: &Kit) -> Option<El> {
    let target = task.target.as_ref().filter(|t| t.reverted.is_none())?;
    let merge = target.merge.as_ref()?;
    let project = task.project_id.clone().flatten();
    let scope = project.as_ref().map(|p| Scope {
        installation: p.installation.clone(),
        id: p.id.clone(),
    });
    let log_entry = record
        .live
        .merge_entry
        .as_ref()
        .filter(|e| e.id == merge.entry && record.live.merge_entry_scope.as_ref() == scope.as_ref())
        .or_else(|| {
            let scope = scope.as_ref()?;
            (app.pages.manager.project.as_ref() == Some(scope))
                .then(|| {
                    app.pages
                        .manager
                        .log_entries
                        .iter()
                        .find(|e| e.id == merge.entry)
                })
                .flatten()
        });
    let mr = merge_mr_tag(task, log_entry);
    let when = crate::pages::clock::ago(&merge.at, app.board.now());
    let default_branch = default_branch_for(app, task, &target.branch);
    let heading = format!("The Project Manager merged {mr} into {}", target.branch);
    let summary = format!(
        "{when} · Nothing reached {default_branch}: that happens with the branch's final merge request, which is yours."
    );
    let mut facts: Vec<El> = Vec::new();
    if let Some(entry) = log_entry {
        if let Some(why) = entry.why.as_deref().filter(|s| !s.trim().is_empty()) {
            facts.push(
                text(why.to_string())
                    .font(k.ty.text_small)
                    .color(k.c.text_base)
                    .wrap()
                    .w_full(),
            );
        }
        let chips: Vec<El> = entry
            .evidence
            .iter()
            .filter(|ev| !ev.starts_with("http://") && !ev.starts_with("https://"))
            .map(|ev| {
                text(ev.clone())
                    .label(ev.clone())
                    .font(k.ty.text_xsmall_medium)
                    .color(k.c.text_muted)
                    .px(6.0)
                    .py(2.0)
                    .radius(k.radius.sm)
                    .border(1.0, k.c.border_weak)
            })
            .collect();
        if !chips.is_empty() {
            facts.push(row().gap(6.0).wrap().w_full().children(chips));
        }
    }
    let mut actions = row().gap(8.0).wrap().center_y();
    if let Some(project) = project {
        if log_entry.is_some_and(|e| e.undone.is_some()) {
            actions = actions.child(
                text("Undone by you")
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_muted),
            );
        } else {
            let inst = project.installation;
            let pid = project.id;
            let entry_id = merge.entry.clone();
            let mr_arg = mr.clone();
            let branch_arg = target.branch.clone();
            actions = actions.child(
                Button::new("Revert the merge…")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .on_press(move |app: &mut App| {
                        app.ask_revert_merge(
                            inst.clone(),
                            pid.clone(),
                            entry_id.clone(),
                            mr_arg.clone(),
                            branch_arg.clone(),
                        )
                    })
                    .build(k)
                    .key("overview-revert-merge"),
            );
        }
        actions = actions
            .child(
                Button::new("Shared branch")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press_tx(|app: &mut App, tx| app.shared_branches_of_task(tx))
                    .build(k)
                    .key("overview-shared-branch"),
            )
            .child(
                Button::new("Log")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press_tx(|app: &mut App, tx| app.manager_log_of_task(tx))
                    .build(k)
                    .key("overview-manager-log"),
            );
    }
    Some(
        col()
            .key("overview-merge-receipt")
            .role("region")
            .label(heading.clone())
            .gap(8.0)
            .padding(14.0)
            .w_full()
            .radius(k.radius.lg)
            .fill(k.c.layer_02)
            .border(1.0, k.c.border_weak)
            .child(
                text(heading)
                    .font(k.ty.text_small_medium)
                    .color(k.c.text_strong),
            )
            .child(
                text(summary)
                    .font(k.ty.text_small)
                    .color(k.c.text_muted)
                    .wrap()
                    .w_full(),
            )
            .children(facts)
            .child(actions),
    )
}

fn standing(record: &Record, task: &Task, k: &Kit) -> El {
    let mut body = vec![
        text(match task.sentence.trim() {
            "" => card_state_label(task),
            sentence => format!("{} · {sentence}", card_state_label(task)),
        })
        .key("overview-state-said")
        .font(k.ty.text_small)
        .color(k.c.text_base)
        .wrap()
        .w_full(),
    ];
    if let Some(strip) = cards::card_flow(task.flow.as_ref()) {
        body.push(
            row()
                .key("overview-flow")
                .role("button")
                .label(format!("{}. Open the Flow", strip.name))
                .focusable(true)
                .focus_ring(2.0, 0.0, k.c.border_focus)
                .gap(8.0)
                .h(26.0)
                .px(6.0)
                .radius(6.0)
                .center_y()
                .hover(k.c.hover)
                .on_press(|app: &mut App| app.show_tab("flow"))
                .child(crate::board::view::flow_glyphs(k, &strip, "overview"))
                .child(
                    text(strip.label)
                        .font(k.ty.text_small)
                        .color(k.c.text_muted)
                        .truncate()
                        .shrink()
                        .a11y_hidden(),
                ),
        );
    }
    body.extend(checks_line(record, k));
    section("overview-state", "Now", k, body)
}

/// The Run's checks in one line: how many proved, by each check's latest attempt.
fn checks_line(record: &Record, k: &Kit) -> Option<El> {
    let groups = super::evidence::check_groups(&record.detail()?.verifications);
    let latest: Vec<&Verification> = groups.iter().map(|group| group[0]).collect();
    if latest.is_empty() {
        return None;
    }
    let open: Vec<&str> = latest
        .iter()
        .filter(|one| !super::evidence::proved(one))
        .map(|one| one.name.as_str())
        .collect();
    let mut said = format!(
        "{} of {} checks proved",
        latest.len() - open.len(),
        latest.len()
    );
    if !open.is_empty() {
        said = format!("{said}; not proved: {}", open.join(", "));
    }
    Some(
        listed(said)
            .help("Open Evidence")
            .on_press(|app: &mut App| app.show_tab("evidence"))
            .build(k)
            .key("overview-checks"),
    )
}

/// The Task's Linear issue and each update Collie was asked to put on it, as its journal holds it.
fn linear(record: &Record, task: Option<&Task>, k: &Kit) -> Option<El> {
    let read = read_of(record).and_then(|c| c.linear.as_ref());
    let (identifier, url) = match (read, task.and_then(|t| t.linear.as_ref())) {
        (Some(read), _) => (read.identifier.clone(), read.url.clone()),
        (None, Some(linked)) => (linked.identifier.clone(), linked.url.clone()),
        (None, None) => return None,
    };
    let open = Button::new(format!("Open {identifier}"))
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .help("Open this Task's issue in Linear")
        .on_press(move |app: &mut App| app.open_link(url.clone()))
        .build(k)
        .key("overview-linear-open");
    let mut body = vec![open];
    let progress = read.map_or(&[][..], |r| r.progress.as_slice());
    if read.is_some() && progress.is_empty() {
        body.push(quiet("No update has been put on it.", k).key("overview-linear-none"));
    }
    for one in progress {
        let state = match one.state {
            LinearProgressItemState::Linked => "posted",
            LinearProgressItemState::Pending => "pending",
            LinearProgressItemState::Failed => "failed",
        };
        let said = format!("{} · {state} · {}", one.kind, one.text);
        let mut entry = col()
            .key(format!("overview-linear-{}", one.event))
            .gap(2.0)
            .w_full()
            .child(
                row()
                    .gap(8.0)
                    .center_y()
                    .w_full()
                    .child(
                        text(said)
                            .font(k.ty.text_small)
                            .color(k.c.text_base)
                            .wrap()
                            .grow(1.0)
                            .min_w(0.0)
                            .selectable(true),
                    )
                    .children(one.url.clone().map(|url| {
                        Button::new("Comment")
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .on_press(move |app: &mut App| app.open_link(url.clone()))
                            .build(k)
                            .key("comment")
                    })),
            );
        if let Some(fix) = &one.fix {
            entry = entry.child(quiet(fix.clone(), k).key("fix"));
        }
        body.push(entry);
    }
    if let Some(read) = read.filter(|r| r.unreadable > 0.0) {
        body.push(
            quiet(
                format!(
                    "{} more could not be read from the journal.",
                    read.unreadable
                ),
                k,
            )
            .key("overview-linear-unreadable"),
        );
    }
    Some(section("overview-linear", "Linear", k, body))
}

/// Each open decision, with where it comes from and its own questionnaire; one another actor
/// settled stays, saying what was settled.
fn decisions(app: &App, record: &Record, k: &Kit) -> Option<El> {
    app.record_archived().is_none().then_some(())?;
    let mut each: Vec<El> = record
        .sitting
        .as_ref()
        .map(|s| {
            s.entries
                .iter()
                .map(|entry| decision(app, record, &entry.question, k))
                .collect()
        })
        .unwrap_or_default();
    if let Some(task_id) = record.task.as_deref()
        && let Some(placed) = app.placed_at(&record.machine, task_id)
        && let Some(collie_desktop_protocol::generated::Decision::Proposal(proposal)) =
            &placed.task.decision
    {
        each.push(crate::board::view::proposed(
            proposal,
            placed.key,
            "overview",
            placed.as_of.is_none(),
            k,
        ));
    }
    (!each.is_empty()).then(|| section("overview-decisions", "Open decisions", k, each))
}

pub(super) fn decision(app: &App, record: &Record, question: &Question, k: &Kit) -> El {
    let source = source_of(question, &record.machine);
    col()
        .key(format!("decision-{}-{}", question.run, question.id))
        .role("group")
        .label(question.text.clone())
        .gap(8.0)
        .padding(12.0)
        .w_full()
        .radius(k.radius.lg)
        .border(1.0, k.c.border_weak)
        .child(
            text(source.clone())
                .key("decision-source")
                .label(source)
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted)
                .wrap()
                .w_full(),
        )
        .child(crate::board::question_form(
            app,
            k,
            &record.installation,
            &record.machine,
            question,
            false,
        ))
}

/// The Task's live agents, each opening its own pane.
fn live_agents(task: &Task) -> Vec<Agent> {
    task.agents
        .iter()
        .filter(|agent| agent.status != super::agents::ENDED)
        .cloned()
        .collect()
}

fn agents(task: &Task, k: &Kit) -> Option<El> {
    let live = live_agents(task);
    if live.is_empty() {
        return None;
    }
    let buttons = agent_tabs(&live, None).into_iter().map(|tab| {
        let name = tab.name.clone();
        Button::new(format!("{} · {}", tab.label, tab.state))
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .help(format!("{} of Run {}", tab.name, tab.run))
            .on_press(move |app: &mut App| app.reach_agent(name.clone()))
            .build(k)
            .key(format!("overview-agent-{}", tab.name))
    });
    Some(section(
        "overview-agents",
        "Agents",
        k,
        [row().gap(8.0).wrap().w_full().children(buttons)],
    ))
}

/// A source that could not be read, why, and a retry that reads it alone.
fn unread(said: String, key: &str, retry: fn(&mut App), k: &Kit) -> El {
    row()
        .gap(8.0)
        .center_y()
        .w_full()
        .child(quiet(said, k).role("alert").grow(1.0).min_w(0.0))
        .child(
            Button::new("Retry")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(retry)
                .build(k)
                .key(key.to_string()),
        )
}

/// The Task's current Run with its Workflow, state and Machine once its host has said them, and
/// the earlier ones folded into a line opening the Flow; read from the Task's own index once
/// the board drops its card.
fn runs(app: &App, record: &Record, task: Option<&Task>, k: &Kit) -> Option<El> {
    let index = match &record.runs {
        Some(Ok(Some(read))) => Some(read),
        _ => None,
    };
    let listed: Vec<String> = match index {
        Some(read) if !read.runs.is_empty() => {
            read.runs.iter().map(|one| one.run.clone()).collect()
        }
        _ => task.map(|task| task.runs.clone()).unwrap_or_default(),
    };
    if listed.is_empty() && !matches!(record.runs, Some(Err(_))) {
        return None;
    }
    let current = task
        .map(|task| &task.run)
        .filter(|run| listed.contains(run))
        .or_else(|| listed.iter().find(|run| **run == record.run))
        .or_else(|| listed.first())
        .cloned()
        .unwrap_or_default();
    let earlier =
        listed.len().saturating_sub(1) + index.map_or(0, |read| read.older.max(0.0) as usize);
    let detail = record.detail();
    let row_of = |run: &String| {
        let shown = *run == record.run;
        let asks = task
            .map(|task| {
                open_questions(task)
                    .iter()
                    .filter(|q| q.run == *run)
                    .count()
            })
            .unwrap_or(0);
        let qualified = index.and_then(|read| read.runs.iter().find(|one| one.run == *run));
        let mut said = match (qualified, detail.filter(|_| shown)) {
            (Some(one), _) => format!(
                "{run} · {} · {} · on {}",
                one.workflow,
                one.state,
                machine_of(app, &one.installation)
            ),
            (None, Some(detail)) => format!("{run} · {} · {}", detail.title, detail.status),
            (None, None) => run.clone(),
        };
        if asks > 0 {
            said = format!("{said} · asks you");
        }
        let pick = run.clone();
        let line = said.clone();
        Button::new(said)
            .label_with(move |font, ink| {
                text(line)
                    .font(font)
                    .color(ink)
                    .truncate()
                    .grow(1.0)
                    .min_w(0.0)
            })
            .variant(if shown {
                ButtonVariant::Contrast
            } else {
                ButtonVariant::Ghost
            })
            .control_size(ControlSize::Small)
            .on_press(move |app: &mut App| app.choose_run(pick.clone()))
            .build(k)
            .key(format!("overview-run-{run}"))
    };
    let mut body = vec![
        col()
            .gap(4.0)
            .w_full()
            .children(listed.iter().filter(|run| **run == current).map(row_of)),
    ];
    let older = index.is_some_and(|read| read.older > 0.0).then(|| {
        Button::new("Older Runs")
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .on_press(App::older_task_runs)
            .build(k)
            .key("overview-runs-older")
    });
    if earlier > 0 {
        let said = match earlier {
            1 => "1 earlier Run".to_string(),
            n => format!("{n} earlier Runs"),
        };
        body.push(fold(app, k, "overview-runs-earlier", "runs", said, || {
            col()
                .gap(4.0)
                .w_full()
                .children(listed.iter().filter(|run| **run != current).map(row_of))
                .children(older)
        }));
    }
    let why = match &record.runs {
        Some(Err(why)) => Some(why.clone()),
        Some(Ok(Some(read))) => read.unreadable.clone(),
        _ => None,
    };
    if let Some(why) = why {
        body.push(unread(
            format!("The Task's Runs could not be read: {why}"),
            "overview-runs-retry",
            App::retry_task_runs,
            k,
        ));
    }
    Some(section("overview-runs", "Runs", k, body))
}

/// The Task's changes as its host read them, or why they are not shown yet.
fn changes_read<'a>(
    record: &'a Record,
    k: &Kit,
    key: &str,
    said: &str,
) -> Result<&'a TaskChangesSuccess, Option<Box<El>>> {
    match &record.changes {
        None if record.task.is_some() && !record.run.is_empty() => Err(Some(Box::new(section(
            key,
            said,
            k,
            [
                quiet(format!("Reading the Task's {}…", said.to_lowercase()), k)
                    .key(format!("{key}-reading")),
            ],
        )))),
        Some(Err(why)) => Err(Some(Box::new(section(
            key,
            said,
            k,
            [unread(
                format!(
                    "The Task's {} could not be read: {why}",
                    said.to_lowercase()
                ),
                &format!("{key}-retry"),
                App::retry_task_changes,
                k,
            )],
        )))),
        Some(Ok(Some(read))) => Ok(read),
        _ => Err(None),
    }
}

/// A key part from a merge request's id, which holds slashes.
fn keyed(id: &str) -> String {
    id.replace('/', "~")
}

/// One Run's part in a change: opened it, or was pointed at it.
fn relation(one: &ChangeRun) -> &'static str {
    match one.relation {
        Relation::Opened => "opened",
        Relation::Targeted => "targeted",
    }
}

/// What a Run did to a merge request by its host's push ledger, with the heads it pushed.
fn did_said(did: &ChangeDid, heads: usize) -> String {
    let counted = |word: &str| match heads {
        0 => word.to_string(),
        1 => format!("{word} · 1 head"),
        n => format!("{word} · {n} heads"),
    };
    match did {
        ChangeDid::Opened => counted("opened"),
        ChangeDid::Pushed => counted("pushed"),
        ChangeDid::None => "no change".into(),
        ChangeDid::NotRecorded => "pushes not recorded".into(),
    }
}

/// Each distinct merge request, by its repository and number, with every Run that opened, pushed
/// to or targeted it; a bare number no repository resolves stays on its own Run.
/// Each merge request panel the Run's record holds: its old tab's value, its URL and its label.
fn mr_panels(record: &Record) -> Vec<(String, Option<String>, String)> {
    let Some(detail) = record.detail() else {
        return Vec::new();
    };
    let url = |panel: Option<&DetailMr>| match panel {
        Some(DetailMr::Details(mr)) => Some(mr.url.clone()),
        _ => None,
    };
    match detail.mrs.as_ref().filter(|mrs| mrs.len() >= 2) {
        Some(mrs) => super::tabs::mr_tabs_of(Some(mrs))
            .into_iter()
            .zip(mrs)
            .map(|(tab, one)| (tab.value, url(one.panel.as_ref()), tab.label))
            .collect(),
        None => detail
            .mr
            .as_ref()
            .map(|panel| {
                let label = super::tabs::mr_tab(url(Some(panel)).as_deref());
                ("mr".to_string(), url(Some(panel)), label)
            })
            .into_iter()
            .collect(),
    }
}

fn mr_fold(app: &App, record: &Record, value: &str, label: String, k: &Kit) -> El {
    let key = format!("fold-{}", keyed(value));
    fold(app, k, &key, value, label, || {
        super::view::mr_tab(record, value, k)
    })
}

fn changes(app: &App, record: &Record, k: &Kit) -> Vec<El> {
    let panels = mr_panels(record);
    let unmatched = |read: Option<&TaskChangesSuccess>| {
        panels
            .iter()
            .filter(move |(_, url, _)| {
                !read.is_some_and(|read| {
                    read.changes
                        .iter()
                        .any(|c| c.url.is_some() && c.url == *url)
                })
            })
            .map(|(value, _, label)| mr_fold(app, record, value, format!("{label} details"), k))
            .collect::<Vec<_>>()
    };
    let read = match changes_read(record, k, "overview-changes", "Changes") {
        Ok(read) => read,
        Err(shown) => {
            let folds = (!panels.is_empty()).then(|| {
                section(
                    "overview-mrs",
                    "Merge requests",
                    k,
                    [col().gap(8.0).w_full().children(unmatched(None))],
                )
            });
            return shown.map(|el| *el).into_iter().chain(folds).collect();
        }
    };
    let superseded: Vec<(String, String)> = match &record.runs {
        Some(Ok(Some(read))) => run_lines(read, None, &record.run, &|i| machine_of(app, i), now())
            .into_iter()
            .filter(|line| line.greyed)
            .filter_map(|line| Some((line.run, line.marks.into_iter().next()?.said)))
            .collect(),
        _ => Vec::new(),
    };
    let said = |workflow: &str, run: &str, installation: &str, words: String| {
        let mut said = format!(
            "{workflow} {run} · {words} · on {}",
            machine_of(app, installation)
        );
        if let Some((_, mark)) = superseded.iter().find(|(one, _)| one == run) {
            said = format!("{said} · {mark}");
        }
        said
    };
    let run_button =
        |installation: &str, run: &str, said: String, key: String, tab: &'static str| {
            let (installation, run, from) =
                (installation.to_string(), run.to_string(), key.clone());
            Button::new(said)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |app: &mut App| {
                    app.open_from_overview(installation.clone(), run.clone(), tab, from.clone())
                })
                .build(k)
                .key(key)
        };
    let mut rows: Vec<El> = read
        .changes
        .iter()
        .map(|change| {
            let listed = change.runs.iter().map(|one| {
                let words = match &one.did {
                    Some(did) => did_said(did, one.heads.as_ref().map_or(0, Vec::len)),
                    None => relation(one).to_string(),
                };
                (&one.installation, &one.run, &one.workflow, words)
            });
            let pushers = change.pushers.iter().flatten().map(|one| {
                (
                    &one.installation,
                    &one.run,
                    &one.workflow,
                    did_said(&one.did, one.heads.len()),
                )
            });
            let runs = listed
                .chain(pushers)
                .map(|(installation, run, workflow, words)| {
                    run_button(
                        installation,
                        run,
                        said(workflow, run, installation, words),
                        format!("change-{}-run-{run}", keyed(&change.id)),
                        "mr",
                    )
                });
            col()
                .key(format!("change-{}", keyed(&change.id)))
                .role("group")
                .label(change.label.clone())
                .gap(4.0)
                .w_full()
                .child(
                    text(match &change.url {
                        Some(url) => format!("{} · {url}", change.label),
                        None => change.label.clone(),
                    })
                    .font(k.ty.text_small)
                    .color(k.c.text_base)
                    .wrap()
                    .w_full()
                    .selectable(true),
                )
                .children(runs)
                .children(
                    panels
                        .iter()
                        .filter(|(_, url, _)| url.is_some() && *url == change.url)
                        .map(|(value, _, _)| {
                            mr_fold(app, record, value, format!("{} details", change.label), k)
                        }),
                )
        })
        .collect();
    rows.extend(unmatched(Some(read)));
    rows.extend(read.unresolved.iter().map(|one| {
        run_button(
            &one.installation,
            &one.run,
            format!(
                "{} · {} {} · its repository is not recorded",
                one.said, one.workflow, one.run
            ),
            format!("change-unresolved-{}", one.run),
            "summary",
        )
    }));
    if rows.is_empty() && read.unreadable.is_none() {
        rows.push(
            quiet("No merge request is recorded for this Task.", k).key("overview-changes-none"),
        );
    }
    if let Some(why) = &read.unreadable {
        rows.push(unread(
            format!("Some of the Task's Runs could not be read: {why}"),
            "overview-changes-retry",
            App::retry_task_changes,
            k,
        ));
    }
    vec![section(
        "overview-changes",
        "Changes",
        k,
        [col().gap(8.0).w_full().children(rows)],
    )]
}

/// Each review report under its own Run, with the revision it recorded and the change it was
/// about, if any; a synthesis is named as one.
fn reviews(app: &App, record: &Record, k: &Kit) -> Option<El> {
    let read = match changes_read(record, k, "overview-reviews", "Reviews") {
        Ok(read) => read,
        Err(shown) => return shown.map(|el| *el),
    };
    if read.reviews.is_empty() {
        return None;
    }
    let rows = read
        .reviews
        .iter()
        .flat_map(|one| std::iter::once(review_row(app, read, one, k)).chain(located(one, k)));
    Some(section(
        "overview-reviews",
        "Reviews",
        k,
        [col().gap(4.0).w_full().children(rows)],
    ))
}

fn review_row(app: &App, read: &TaskChangesSuccess, one: &TaskReview, k: &Kit) -> El {
    let key = format!("review-{}-{}", one.run, one.source);
    let what = match (&one.verdict, &one.unavailable) {
        (Some(verdict), _) => format!("{verdict} · {} findings, {} open", one.findings, one.open),
        (None, Some(why)) => format!("unreadable: {why}"),
        (None, None) => format!("{} findings, {} open", one.findings, one.open),
    };
    let at = match &one.revision {
        Some(head) => format!("at {}", &head[..head.len().min(8)]),
        None => "revision not recorded".to_string(),
    };
    let about = match &one.change {
        Some(id) => read
            .changes
            .iter()
            .find(|change| change.id == *id)
            .map_or(id.clone(), |change| change.label.clone()),
        None => "no merge request".to_string(),
    };
    let said = format!(
        "{}{what} · {} {} {} on {} · {at} · {about}",
        if one.synthesis { "Synthesis · " } else { "" },
        one.workflow,
        one.run,
        one.source,
        machine_of(app, &one.installation)
    );
    let (installation, run, from) = (one.installation.clone(), one.run.clone(), key.clone());
    listed(said)
        .on_press(move |app: &mut App| {
            app.open_from_overview(installation.clone(), run.clone(), "review", from.clone())
        })
        .build(k)
        .key(key)
}

/// A report's findings placed on the revision reviewed, each opening there in the reader.
fn located(one: &TaskReview, k: &Kit) -> Vec<El> {
    one.located
        .iter()
        .enumerate()
        .filter_map(|(at, finding)| {
            let (change, spot) = recorded_at(one.reviewed.as_ref(), finding)?;
            let key = format!("review-{}-{}-finding-{at}", one.run, one.source);
            let said = format!(
                "{}:{} at {} · {}",
                spot.path,
                spot.first,
                change.head.get(..7).unwrap_or(""),
                finding.title
            );
            let (installation, run, from) =
                (one.installation.clone(), one.run.clone(), key.clone());
            Some(
                listed(said)
                    .on_press(move |app: &mut App| {
                        app.open_overview_finding(
                            installation.clone(),
                            run.clone(),
                            from.clone(),
                            change.clone(),
                            spot.clone(),
                        )
                    })
                    .build(k)
                    .key(key),
            )
        })
        .collect()
}

/// What the Task's Runs hold as evidence, each item opening in its own Run's record; a Run
/// whose evidence could not be read says so and is read again alone.
fn evidence(app: &App, record: &Record, k: &Kit) -> Option<El> {
    let read = match &record.runs {
        None if record.task.is_some() && !record.run.is_empty() => {
            return Some(section(
                "overview-evidence",
                "Evidence",
                k,
                [quiet("Reading the Task's evidence…", k).key("overview-evidence-reading")],
            ));
        }
        Some(Ok(Some(read))) => read,
        _ => return None,
    };
    let mut rows = Vec::new();
    for one in &read.runs {
        if let Some(why) = &one.unavailable {
            let (installation, run) = (one.installation.clone(), one.run.clone());
            rows.push(
                row()
                    .key(format!("evidence-unread-{}", one.run))
                    .gap(8.0)
                    .center_y()
                    .w_full()
                    .child(
                        quiet(
                            format!("Run {}'s evidence could not be read: {why}", one.run),
                            k,
                        )
                        .role("alert")
                        .grow(1.0)
                        .min_w(0.0),
                    )
                    .child(
                        Button::new("Retry")
                            .variant(ButtonVariant::Outline)
                            .control_size(ControlSize::Small)
                            .on_press(move |app: &mut App| {
                                app.retry_run_evidence(installation.clone(), run.clone())
                            })
                            .build(k)
                            .key(format!("evidence-retry-{}", one.run)),
                    ),
            );
            continue;
        }
        rows.extend(
            one.evidence
                .iter()
                .map(|item| evidence_row(app, one, item, k)),
        );
    }
    if rows.is_empty() {
        return None;
    }
    Some(section(
        "overview-evidence",
        "Evidence",
        k,
        [col().gap(4.0).w_full().children(rows)],
    ))
}

/// One evidence item, named with its kind, revision, Run and Machine, as two Runs' items of one
/// name stay apart.
fn evidence_row(app: &App, one: &TaskRun, item: &Artefact, k: &Kit) -> El {
    let key = format!("evidence-{}-{}", one.run, item.id);
    let said = format!(
        "{} · {} revision {} · {} {} on {}",
        item.title,
        item.role,
        item.revision,
        one.workflow,
        one.run,
        machine_of(app, &one.installation)
    );
    let (installation, run, id, revision, from) = (
        one.installation.clone(),
        one.run.clone(),
        item.id.clone(),
        item.revision,
        key.clone(),
    );
    listed(said)
        .on_press(move |app: &mut App| {
            app.open_evidence(
                installation.clone(),
                run.clone(),
                id.clone(),
                revision,
                from.clone(),
            )
        })
        .build(k)
        .key(key)
}

fn listed(said: String) -> Button {
    let shown = said.clone();
    Button::new(said)
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .label_with(move |font, ink| {
            text(shown.clone())
                .font(font)
                .color(ink)
                .truncate()
                .help_when_truncated(shown)
                .grow(1.0)
                .min_w(0.0)
        })
}

/// The earlier pages kept in front of a newest read, unless entries between them are missing.
fn joined(earlier: Option<Activity>, read: Option<&TaskContextSuccess>) -> Option<Activity> {
    let mut earlier = earlier?;
    let first = read?
        .activity
        .posts
        .first()
        .map_or(f64::INFINITY, |p| p.seq);
    let last = earlier.posts.last().map_or(0.0, |p| p.seq);
    earlier.posts.retain(|p| p.seq < first);
    (first <= last + 1.0).then_some(earlier)
}

pub(super) fn read_of(record: &Record) -> Option<&TaskContextSuccess> {
    record.context.as_ref()?.as_ref().ok()?.as_ref()
}

/// The Activity shown: the earlier pages read, then the newest.
fn posts_of(record: &Record) -> Vec<&Post> {
    let newest = read_of(record).map_or(&[][..], |c| c.activity.posts.as_slice());
    let first = newest.first().map_or(f64::INFINITY, |p| p.seq);
    let earlier = record.live.earlier.iter().flat_map(|e| &e.posts);
    earlier.filter(|p| p.seq < first).chain(newest).collect()
}

/// The Task's Activity in order, each entry opening the Run it came from, then the composer.
fn activity(record: &Record, task: Option<&Task>, read_only: bool, k: &Kit) -> Option<El> {
    record.task.as_ref()?;
    let posts = posts_of(record);
    let older = match &record.live.earlier {
        Some(earlier) => earlier.older,
        None => read_of(record).map_or(0.0, |c| c.activity.older),
    };
    let earlier = (older > 0.0).then(|| {
        Button::new(format!("Show {older} earlier"))
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .disabled(record.live.paging)
            .on_press(App::read_earlier)
            .build(k)
            .key("activity-earlier")
    });
    let rows = posts.into_iter().map(|post| {
        let said = format!(
            "{} · {} · {}",
            post.actor.by,
            when_of(&post.at, now()),
            post.text
        );
        let run = post.source.as_ref().and_then(|s| s.run.clone());
        row()
            .key(format!("activity-{}", post.id))
            .gap(8.0)
            .center_y()
            .w_full()
            .child(
                text(said)
                    .font(k.ty.text_small)
                    .color(k.c.text_base)
                    .wrap()
                    .grow(1.0)
                    .min_w(0.0)
                    .selectable(true),
            )
            .children(run.map(|run| {
                let pick = run.clone();
                Button::new(format!("Run {run}"))
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(move |app: &mut App| app.choose_run(pick.clone()))
                    .build(k)
                    .key("activity-run")
            }))
    });
    Some(section(
        "overview-activity",
        "Activity",
        k,
        [
            col().gap(6.0).w_full().children(earlier).children(rows),
            if read_only {
                col()
            } else {
                composer(record, task, k)
            },
        ],
    ))
}

/// Where a Task post goes, and its words; Cmd/Ctrl+Enter posts them.
fn composer(record: &Record, task: Option<&Task>, k: &Kit) -> El {
    let to = format!(
        "Posts to {}",
        task.map_or_else(|| "this Task".to_string(), |t| t.name.clone())
    );
    let ready = !record.live.post.text.trim().is_empty();
    col()
        .key("overview-post-composer")
        .role("group")
        .label(to.clone())
        .gap(6.0)
        .w_full()
        .child(
            TextArea::new(&record.live.post)
                .width(None)
                .auto_grow(2, 8)
                .label("Comment on this Task")
                .placeholder("Comment on this Task; Cmd/Ctrl+Enter posts it")
                .on_edit(|app: &mut App| {
                    &mut app.record.open.as_mut().expect("an open record").live.post
                })
                // Return starts a new line; Cmd/Ctrl+Return posts.
                .on_submit(|app: &mut App, _: &mut Tx| {
                    if let Some(record) = &mut app.record.open {
                        record.live.post.insert("\n");
                    }
                })
                .on_key(|app: &mut App, ev: &KeyEvent, _: &mut Tx| {
                    let post = ev.key == Key::Enter && ev.mods.cmd;
                    if post {
                        app.post_to_task();
                    }
                    post
                })
                .build(k)
                .key("overview-post")
                .w_full(),
        )
        .child(
            row()
                .gap(8.0)
                .center_y()
                .w_full()
                .child(
                    text(to.clone())
                        .key("overview-post-to")
                        .label(to)
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_muted)
                        .wrap()
                        .grow(1.0)
                        .min_w(0.0),
                )
                .child(
                    Button::new("Post")
                        .variant(ButtonVariant::Submit)
                        .disabled(!ready)
                        .on_press(App::post_to_task)
                        .build(k)
                        .key("overview-post-send"),
                ),
        )
}
