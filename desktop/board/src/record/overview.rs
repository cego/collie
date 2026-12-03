//! A Task's Overview: its goal and Done when from the current spec, how it stands, its open
//! decisions answered in place, the agents it can reach, its Runs and its Activity.

use super::Record;
use super::agents::agent_tabs;
use super::view::{quiet, section, segment, segments};
use super::when::{now, when_of};
use crate::App;
use crate::board::answers::{Now, Sitting, open_questions, source_of};
use crate::board::cards::card_state_label;
use crate::board::model::Scope;
use crate::calls::CallError;
use collie_desktop_protocol::generated::{Task, TaskContextSuccess};
use rune::{El, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};
use serde_json::json;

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
    }

    /// The Overview's decisions see the board and the answers as they now stand.
    pub(crate) fn overview_sees(&mut self) {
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

    /// The open record, where it was opened through its Task.
    fn overview_of(&self) -> Option<&Record> {
        self.record.open.as_ref().filter(|r| r.task.is_some())
    }

    /// Reads the Task's spec and Activity from its host, once per opening.
    pub(super) fn read_task_context(&mut self) {
        let Some(record) = self.overview_of().filter(|r| r.context.is_none()) else {
            return;
        };
        let (Some(core), Some(task)) = (self.core.clone(), record.task.clone()) else {
            return;
        };
        let serial = record.serial;
        core.request(
            "taskContext",
            json!({"installation": record.installation, "task": task}),
            move |app: &mut App, read: Result<Option<TaskContextSuccess>, CallError>| {
                if let Some(record) = app.record.open.as_mut().filter(|r| r.serial == serial) {
                    record.context = Some(read.map_err(|failed| failed.0));
                }
            },
        );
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
        if let Some(record) = &mut self.record.open {
            record.picked = Some(agent);
        }
        if self.record_tab() == "terminal" {
            self.reconnect();
        } else {
            self.show_tab("terminal");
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

    /// Opens the board of the Task's Project, or the board the record was opened over.
    pub fn open_crumb(&mut self, project: Option<Scope>, tx: &mut Tx) {
        match project {
            Some(scope) => self.open_scope(Some(scope), tx),
            None => self.back(),
        }
    }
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

/// Project, then Task: the Task's own Project, or the Board where it has none.
pub(super) fn breadcrumb(app: &App, k: &Kit) -> Option<El> {
    let task = app.task_of_record()?;
    let project = project_of(app, task);
    let (said, scope) = match project {
        Some((name, scope)) => (name, Some(scope)),
        None => ("Board".to_string(), None),
    };
    let crumb = |said: String, key: &str| {
        Button::new(said)
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .build(k)
            .key(key.to_string())
    };
    Some(
        row()
            .key("record-breadcrumb")
            .role("navigation")
            .label(format!("{said} › {}", task.name))
            .gap(2.0)
            .center_y()
            .min_w(0.0)
            .child(
                crumb(said, "crumb-project")
                    .on_press_tx(move |app: &mut App, tx| app.open_crumb(scope.clone(), tx)),
            )
            .child(
                text("›")
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_faint)
                    .a11y_hidden(),
            )
            .child(crumb(task.name.clone(), "crumb-task").on_press(App::show_overview)),
    )
}

/// The Task's Runs as a compact selector, where it has more than one.
pub(super) fn run_selector(app: &App, record: &Record, k: &Kit) -> Option<El> {
    record.task.as_ref()?;
    let task = app.task_of_record()?;
    if task.runs.len() < 2 {
        return None;
    }
    let runs = task.runs.iter().map(|run| {
        let pick = run.clone();
        segment(run.clone(), *run == record.run, k)
            .on_press(move |app: &mut App| app.choose_run(pick.clone()))
            .key(format!("run-{run}"))
            .role("tab")
            .label(format!("Run {run}"))
    });
    Some(
        segments(k)
            .key("run-selector")
            .role("tablist")
            .label("Runs of this Task")
            .focus_group()
            .children(runs),
    )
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
    let mut sections = Vec::new();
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
    sections.push(section("overview-goal", "Goal", k, said));
    if let Some(task) = task {
        sections.push(section(
            "overview-state",
            "Now",
            k,
            [
                text(format!("{} · {}", card_state_label(task), task.sentence))
                    .key("overview-state-said")
                    .font(k.ty.text_small)
                    .color(k.c.text_base)
                    .wrap()
                    .w_full(),
            ],
        ));
    }
    if let Some(decisions) = decisions(app, record, k) {
        sections.push(decisions);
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
    if let Some(task) = task {
        sections.extend(agents(task, k));
        sections.extend(runs(record, task, k));
    }
    sections.extend(activity(context, k));
    super::view::ruled(
        col().key("overview").w_full().max_w(super::view::READING_W),
        sections,
        k,
    )
}

/// Each open decision, with where it comes from and its own questionnaire; one another actor
/// settled stays, saying what was settled.
fn decisions(app: &App, record: &Record, k: &Kit) -> Option<El> {
    let sitting = record.sitting.as_ref().filter(|s| !s.entries.is_empty())?;
    let each = sitting.entries.iter().map(|entry| {
        let question = &entry.question;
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
            ))
    });
    Some(section("overview-decisions", "Open decisions", k, each))
}

/// The Task's live agents, each opening its own pane.
fn agents(task: &Task, k: &Kit) -> Option<El> {
    let live: Vec<_> = task
        .agents
        .iter()
        .filter(|agent| agent.status != super::agents::ENDED)
        .cloned()
        .collect();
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

/// The Task's Runs, the one shown first, each opening its own record.
fn runs(record: &Record, task: &Task, k: &Kit) -> Option<El> {
    if task.runs.is_empty() {
        return None;
    }
    let detail = record.detail();
    let rows = task.runs.iter().map(|run| {
        let shown = *run == record.run;
        let asks = open_questions(task)
            .iter()
            .filter(|q| q.run == *run)
            .count();
        let mut said = run.clone();
        if let Some(detail) = detail.filter(|_| shown) {
            said = format!("{said} · {} · {}", detail.title, detail.status);
        }
        if asks > 0 {
            said = format!("{said} · asks you");
        }
        let pick = run.clone();
        Button::new(said)
            .variant(if shown {
                ButtonVariant::Contrast
            } else {
                ButtonVariant::Ghost
            })
            .control_size(ControlSize::Small)
            .on_press(move |app: &mut App| app.choose_run(pick.clone()))
            .build(k)
            .key(format!("overview-run-{run}"))
    });
    Some(section(
        "overview-runs",
        "Runs",
        k,
        [col().gap(4.0).w_full().children(rows)],
    ))
}

/// The Task's Activity in order, each entry opening the Run it came from.
fn activity(context: Option<&TaskContextSuccess>, k: &Kit) -> Option<El> {
    let posts = &context?.activity.posts;
    if posts.is_empty() {
        return None;
    }
    let rows = posts.iter().map(|post| {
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
        [col().gap(6.0).w_full().children(rows)],
    ))
}
