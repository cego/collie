//! The Archived page: Tasks archived off the board, read a page at a time from each Machine that
//! holds them and listed newest first, searched and filtered by Project; and the Flock's archived
//! Projects. Each can be restored, with an undo.

use crate::App;
use crate::board::model::project_rows;
use crate::calls::{CallError, Stop};
use crate::pages::common::{heading, muted, page};
use crate::shell::Page;
use collie_desktop_chat::attachments::iso_of;
use collie_desktop_protocol::generated::{
    ArchivedBy, FinishedTask, FinishedTasksPayload, FinishedTasksSuccess, FlockSettingsSuccess,
    ProjectId,
};
use rune::{El, TextEdit, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Select, TextInput};
use serde_json::json;
use std::cmp::Ordering;
use std::collections::BTreeMap;

/// One Machine's archived Tasks, as far as they have been read.
#[derive(Debug, Default)]
pub struct Source {
    pub tasks: Vec<FinishedTask>,
    /// Its next page's cursor; none once its last page is in.
    pub next: Option<String>,
    pub reading: bool,
    pub failed: Option<String>,
}

#[derive(Default)]
pub struct Archived {
    /// Each Machine's, by installation.
    pub sources: BTreeMap<String, Source>,
    /// Counts the fresh reads, so a late page for a search since changed is dropped.
    serial: u64,
    pub query: TextEdit,
    /// The Project the Tasks are filtered to; none is every Project.
    pub project: Option<ProjectId>,
    pub choosing: bool,
    /// The Flock's `board.done_days`, once read.
    pub done_days: Option<f64>,
    settings: Option<Stop>,
}

/// Newest first, the same on every Machine.
fn newer(a: &FinishedTask, b: &FinishedTask) -> Ordering {
    b.archived_at
        .total_cmp(&a.archived_at)
        .then_with(|| b.task.cmp(&a.task))
        .then_with(|| b.installation.cmp(&a.installation))
}

impl Archived {
    pub fn opened(app: &mut App) {
        app.read_archived();
        app.watch_done_days();
    }

    /// The newest last Task of the Machines with a page unread: nothing older can be listed yet,
    /// as that page may hold Tasks newer than it.
    fn floor(&self) -> Option<&FinishedTask> {
        self.sources
            .values()
            .filter(|source| source.next.is_some())
            .filter_map(|source| source.tasks.last())
            .min_by(|a, b| newer(a, b))
    }

    /// Every Machine's Tasks read so far, newest first, down to the floor.
    pub fn shown(&self) -> Vec<&FinishedTask> {
        let floor = self.floor();
        let mut all: Vec<&FinishedTask> = self
            .sources
            .values()
            .flat_map(|source| &source.tasks)
            .filter(|task| floor.is_none_or(|floor| newer(task, floor) != Ordering::Greater))
            .collect();
        all.sort_by(|a, b| newer(a, b));
        all
    }

    pub fn more(&self) -> bool {
        self.sources.values().any(|source| source.next.is_some())
    }

    /// The Machines whose next page the floor waits on, and their cursors.
    fn waited_on(&self) -> Vec<(String, String)> {
        let Some(floor) = self.floor() else {
            return Vec::new();
        };
        self.sources
            .iter()
            .filter(|(_, source)| !source.reading)
            .filter(|(_, source)| {
                source
                    .tasks
                    .last()
                    .is_some_and(|last| newer(last, floor) == Ordering::Equal)
            })
            .filter_map(|(installation, source)| Some((installation.clone(), source.next.clone()?)))
            .collect()
    }

    pub(crate) fn days(&self) -> String {
        match self.done_days.unwrap_or(1.0) as i64 {
            1 => "1 day".to_string(),
            n => format!("{n} days"),
        }
    }
}

fn done_days_of(flock: &FlockSettingsSuccess) -> Option<f64> {
    let value = flock.settings.get("board.done_days")?.value.as_ref()?;
    value.as_f64().or_else(|| value.as_str()?.parse().ok())
}

/// An Ending in Collie's words; one this build does not know ended as Finished.
fn ending_said(ending: Option<&str>) -> &'static str {
    match ending {
        None => "not recorded",
        Some("released") => "Released",
        Some("merged") => "Merged",
        Some("superseded") => "Superseded",
        Some("abandoned") => "Abandoned",
        Some("stopped") => "Stopped",
        Some(_) => "Finished",
    }
}

/// An Ending as the page says it, naming the branch a merge went into when it was not the default.
fn ending_of(task: &FinishedTask) -> String {
    match (task.ending.as_deref(), &task.merged_into) {
        (Some("merged"), Some(into)) => format!("Merged into {}", into.branch),
        (ending, _) => ending_said(ending).to_string(),
    }
}

/// Why a Task was archived, as the page and its read-only record say it.
fn why_archived(state: &Archived, task: &FinishedTask) -> Option<String> {
    task.archived_by.as_ref().map(|by| match by {
        ArchivedBy::Age => format!("after {} in Done", state.days()),
        ArchivedBy::Hand => "by hand".to_string(),
    })
}

impl App {
    /// Follows the Flock's `board.done_days`, once.
    pub fn watch_done_days(&mut self) {
        let Some(core) = self.core.clone() else {
            return;
        };
        if self.pages.archived.settings.is_none() {
            self.pages.archived.settings = Some(core.stream(
                "flockSettings",
                (),
                |app: &mut App, read: Result<FlockSettingsSuccess, CallError>| {
                    if let Ok(flock) = read {
                        app.pages.archived.done_days = done_days_of(&flock);
                    }
                },
            ));
        }
    }

    /// What the record of an archived Task says above its tabs: when and why it was archived,
    /// and how it ended.
    pub(crate) fn archived_note(&self, task: &FinishedTask) -> String {
        let at = crate::record::when::when_at(&iso_of(task.archived_at), self.board.now(), |_| {
            self.offset() as i64
        });
        let archived = match why_archived(&self.pages.archived, task) {
            Some(why) => format!("Archived {at}, {why}."),
            None => format!("Archived {at}."),
        };
        let ending = ending_of(task);
        let ended = match &task.mr {
            Some(mr) => format!("{ending} · {mr}."),
            None => format!("{ending}."),
        };
        format!(
            "{archived} {ended} This Task is read-only: its plan, Flow, Evidence and diff are as \
             they were when it ended."
        )
    }

    /// Opens the Archived page filtered to `project`, or to every Project.
    pub fn open_archived(&mut self, project: Option<ProjectId>) {
        self.pages.archived.project = project;
        self.pages.archived.query = TextEdit::default();
        self.open_page(Page::Archived);
    }

    /// Filters the Tasks to `project`, or to every Project, and reads them afresh.
    pub fn choose_archived_project(&mut self, project: Option<ProjectId>) {
        self.pages.archived.project = project;
        self.pages.archived.choosing = false;
        self.read_archived();
    }

    /// Reads the first page of the archived Tasks the search and filter ask for, from every
    /// Machine.
    pub fn read_archived(&mut self) {
        let archived = &mut self.pages.archived;
        archived.serial += 1;
        archived.sources = self
            .machines
            .iter()
            .map(|shown| (shown.machine.installation.clone(), Source::default()))
            .collect();
        let every: Vec<String> = archived.sources.keys().cloned().collect();
        for installation in every {
            self.archived_page(installation, None);
        }
    }

    /// The next page of each Machine the list waits on.
    pub fn older_archived(&mut self) {
        for (installation, next) in self.pages.archived.waited_on() {
            self.archived_page(installation, Some(next));
        }
    }

    /// Reads again the page a Machine could not give, leaving the others as they are.
    pub fn retry_archived(&mut self, installation: &str) {
        let next = self
            .pages
            .archived
            .sources
            .get(installation)
            .and_then(|source| source.next.clone());
        self.archived_page(installation.to_string(), next);
    }

    fn archived_page(&mut self, installation: String, before: Option<String>) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let archived = &mut self.pages.archived;
        let serial = archived.serial;
        if let Some(source) = archived.sources.get_mut(&installation) {
            source.reading = true;
            source.failed = None;
        }
        let q = archived.query.text.trim();
        let payload = FinishedTasksPayload {
            installation: installation.clone(),
            project: archived.project.clone().map(Some),
            q: (!q.is_empty()).then(|| Some(q.to_string())),
            before: before.map(Some),
        };
        core.request(
            "finishedTasks",
            payload,
            move |app: &mut App, read: Result<FinishedTasksSuccess, CallError>| {
                app.archived_heard(serial, &installation, read)
            },
        );
    }

    fn archived_heard(
        &mut self,
        serial: u64,
        installation: &str,
        read: Result<FinishedTasksSuccess, CallError>,
    ) {
        let archived = &mut self.pages.archived;
        if archived.serial != serial {
            return;
        }
        let Some(source) = archived.sources.get_mut(installation) else {
            return;
        };
        source.reading = false;
        match read {
            Ok(page) => {
                source.tasks.extend(page.tasks);
                source.next = page.next;
            }
            Err(failed) => source.failed = Some(failed.0),
        }
    }

    /// Opens an archived Task on its Overview, through its newest Run, read-only while it stays
    /// archived; Back returns here.
    pub fn open_archived_task(&mut self, task: FinishedTask, run: String) {
        let machine = self.machine_name(&task.installation);
        // WARNING: no card placed it, so a card opened before must not close it.
        self.board.opened = None;
        self.open_placed(task.installation.clone(), run, machine, task.task.clone());
        if let Some(record) = &mut self.record.open {
            record.archived = Some(task);
        }
        self.nav.page = Page::Board;
        self.nav.returns_to = Some(Page::Archived);
    }

    /// Puts an archived Task back on the board; its toast's Undo archives it again.
    pub fn restore_task(&mut self, installation: String, task: String) {
        self.act_undoable(
            &installation,
            json!({"_tag": "TaskRestore", "task": task}),
            json!({"_tag": "TaskArchive", "task": task}),
        );
    }

    /// Puts an archived Project back in the sidebar; its toast's Undo archives it again.
    pub fn restore_project(&mut self, installation: String, project: String) {
        self.act_undoable(
            &installation,
            json!({"_tag": "ProjectRestore", "project": project}),
            json!({"_tag": "ProjectArchive", "project": project}),
        );
    }

    pub(crate) fn machine_name(&self, installation: &str) -> String {
        self.machines
            .iter()
            .find(|shown| shown.machine.installation == installation)
            .map_or_else(
                || installation.to_string(),
                |shown| shown.machine.name.clone(),
            )
    }
}

/// Every Project of the Flock, archived ones too, as the select names them.
fn projects(app: &App) -> Vec<(String, ProjectId)> {
    let every: Vec<(&str, &collie_desktop_protocol::generated::Project)> = app
        .machines
        .iter()
        .flat_map(|shown| {
            shown
                .projects
                .iter()
                .map(|project| (shown.machine.installation.as_str(), project))
        })
        .collect();
    let mut named: Vec<(String, ProjectId)> = every
        .iter()
        .map(|(installation, project)| {
            let twin = every
                .iter()
                .filter(|(_, other)| other.name == project.name)
                .count()
                > 1;
            let name = if twin {
                format!("{} on {}", project.name, app.machine_name(installation))
            } else {
                project.name.clone()
            };
            let id = ProjectId {
                installation: installation.to_string(),
                id: project.id.clone(),
            };
            (name, id)
        })
        .collect();
    named.sort_by(|a, b| a.0.cmp(&b.0));
    named
}

pub(crate) fn project_name(app: &App, id: &ProjectId) -> Option<String> {
    app.machines
        .iter()
        .filter(|shown| shown.machine.installation == id.installation)
        .flat_map(|shown| &shown.projects)
        .find(|project| project.id == id.id)
        .map(|project| project.name.clone())
}

/// One column of a row, cut to its width; the row's own label says it whole.
fn cell(k: &Kit, said: impl Into<String>, width: f32) -> El {
    text(said.into())
        .font(k.ty.small)
        .color(k.c.text_muted)
        .wrap()
        .w(width)
        .shrink()
        .a11y_hidden()
}

const TITLE: f32 = 180.0;
const PROJECT: f32 = 150.0;
const ENDING: f32 = 104.0;
const MR: f32 = 90.0;
const WHEN: f32 = 176.0;
const RESTORE: f32 = 72.0;

fn columns(k: &Kit) -> El {
    row()
        .w_full()
        .gap(12.0)
        .a11y_hidden()
        .child(
            row()
                .grow(1.0)
                .min_w(TITLE)
                .child(text("Task").font(k.ty.small).color(k.c.text_muted)),
        )
        .child(cell(k, "Project", PROJECT))
        .child(cell(k, "Ending", ENDING))
        .child(cell(k, "MR", MR))
        .child(cell(k, "Archived", WHEN))
        .child(el().w(RESTORE))
}

fn task_row(app: &App, k: &Kit, task: &FinishedTask, compact: bool) -> El {
    let state = &app.pages.archived;
    let project = task
        .project_id
        .as_ref()
        .and_then(|id| project_name(app, id))
        .unwrap_or_else(|| "Unsorted".to_string());
    let at = crate::record::when::when_at(&iso_of(task.archived_at), app.board.now(), |_| {
        app.offset() as i64
    });
    let archived = format!("archived {at}");
    let why = why_archived(state, task);
    let ending = ending_of(task);
    let mr = task
        .mr
        .clone()
        .unwrap_or_else(|| "no merge request".to_string());
    let mut said = vec![
        task.label.clone(),
        project.clone(),
        ending.clone(),
        mr.clone(),
        archived.clone(),
    ];
    said.extend(why.clone());
    let opens = task.run.clone().map(|run| (task.clone(), run));
    let (installation, id) = (task.installation.clone(), task.task.clone());
    let mut title = row()
        .key(format!("archived-open-{}-{}", task.installation, task.task))
        .grow(1.0)
        .min_w(TITLE)
        .child(
            text(task.label.clone())
                .font(k.ty.body_medium)
                .color(k.c.text_strong)
                .truncate()
                .a11y_hidden(),
        )
        .role("button")
        .label(format!("Open {}", task.label))
        .focusable(true);
    if let Some((task, run)) = opens {
        title =
            title.on_press(move |app: &mut App| app.open_archived_task(task.clone(), run.clone()));
    }
    let line = row()
        .key(format!("archived-task-{}-{}", task.installation, task.task))
        .role("group")
        .label(said.join(" · "))
        .w_full()
        .gap(12.0)
        .center_y();
    let line = if compact {
        line.child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(4.0)
                .child(title.w_full())
                .child(muted(k, said[1..].join(" · ")).a11y_hidden()),
        )
    } else {
        line.child(title)
            .child(cell(k, project, PROJECT))
            .child(cell(k, ending, ENDING))
            .child(cell(k, mr, MR))
            .child(
                col()
                    .w(WHEN)
                    .shrink()
                    .a11y_hidden()
                    .child(cell(k, at, WHEN).w_full())
                    .children(why.map(|why| cell(k, why, WHEN).w_full())),
            )
    };
    line.child(
        Button::new("Restore")
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .help("Put it back in Done")
            .on_press(move |app: &mut App| app.restore_task(installation.clone(), id.clone()))
            .build(k)
            .w(RESTORE)
            .key(format!(
                "archived-restore-{}-{}",
                task.installation, task.task
            )),
    )
}

fn tasks_section(app: &App, k: &Kit, layer: &mut Vec<El>) -> Vec<El> {
    let state = &app.pages.archived;
    let choices = projects(app);
    let mut names = vec!["All Projects".to_string()];
    names.extend(choices.iter().map(|(name, _)| name.clone()));
    let current = state
        .project
        .as_ref()
        .and_then(|chosen| choices.iter().find(|(_, id)| id == chosen))
        .map_or("All Projects", |(name, _)| name.as_str());
    // ponytail: the widest name at an average glyph's width; measure the text if one still wraps.
    let width = names
        .iter()
        .map(|name| name.chars().count() as f32 * 7.5 + 56.0)
        .fold(160.0, f32::max);
    let select = Select::new("archived-project", &names)
        .label("Project")
        .width(width)
        .current(Some(current))
        .open(state.choosing)
        .on_toggle(|app: &mut App| app.pages.archived.choosing ^= true)
        .on_close(|app: &mut App| app.pages.archived.choosing = false)
        .on_choose(move |app: &mut App, name: &str, _| {
            let chosen = choices
                .iter()
                .find(|(named, _)| named == name)
                .map(|(_, id)| id.clone());
            app.choose_archived_project(chosen);
        })
        .build(k, layer);
    let compact = app.nav.page_width.is_some_and(|width| width < 880.0);
    let filters = if compact { col() } else { row().center_y() };
    let filters = filters
        .w_full()
        .gap(8.0)
        .child(
            TextInput::new(&state.query)
                .width(None)
                .label("Search")
                .placeholder("Title, merge request or how it ended")
                .on_edit(|app: &mut App| &mut app.pages.archived.query)
                .on_submit(|app: &mut App, _: &mut Tx| app.read_archived())
                .build(k)
                .key("archived-query")
                .grow(1.0)
                .min_w(0.0),
        )
        .child(el().key("archived-project").child(select));
    let shown = state.shown();
    let mut part = vec![heading(k, "Tasks"), filters];
    if !compact && !shown.is_empty() {
        part.push(columns(k));
    }
    part.extend(shown.iter().map(|task| task_row(app, k, task, compact)));
    for (installation, source) in &state.sources {
        let machine = app.machine_name(installation);
        if source.reading {
            part.push(
                muted(k, format!("Reading {machine}…"))
                    .key(format!("archived-reading-{installation}")),
            );
        }
        if let Some(why) = &source.failed {
            let again = installation.clone();
            part.push(
                row()
                    .gap(8.0)
                    .center_y()
                    .w_full()
                    .child(
                        text(format!(
                            "{machine}'s archived Tasks could not be read: {why}"
                        ))
                        .key(format!("archived-unread-{installation}"))
                        .role("alert")
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .grow(1.0)
                        .min_w(0.0),
                    )
                    .child(
                        Button::new("Retry")
                            .variant(ButtonVariant::Outline)
                            .control_size(ControlSize::Small)
                            .on_press(move |app: &mut App| app.retry_archived(&again))
                            .build(k)
                            .key(format!("archived-retry-{installation}")),
                    ),
            );
        }
    }
    let settled = state
        .sources
        .values()
        .all(|source| !source.reading && source.failed.is_none());
    if state.more() {
        part.push(
            Button::new("Older")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(App::older_archived)
                .build(k)
                .key("archived-older"),
        );
    } else if shown.is_empty() && settled {
        let filtered = state.project.is_some() || !state.query.text.trim().is_empty();
        part.push(
            muted(
                k,
                if filtered {
                    "No archived Task matches."
                } else {
                    "No Task is archived."
                },
            )
            .key("archived-none"),
        );
    }
    part
}

fn projects_section(app: &App, k: &Kit) -> Vec<El> {
    let (_, archived) = project_rows(&app.machines);
    let mut part = vec![heading(k, "Projects")];
    if archived.is_empty() {
        part.push(muted(k, "No Project is archived."));
    }
    for project in archived {
        let mut said = vec![
            project.project.name.clone(),
            format!("on {}", app.machine_name(project.installation)),
            match project.project.tasks as i64 {
                1 => "1 open Task".to_string(),
                n => format!("{n} open Tasks"),
            },
        ];
        if let Some(at) = project.project.archived_at {
            said.push(format!(
                "archived {}",
                crate::record::when::when_at(&iso_of(at), app.board.now(), |_| {
                    app.offset() as i64
                })
            ));
        }
        let scope = project.scope();
        let (installation, id) = (scope.installation.clone(), scope.id.clone());
        let key = format!("{}-{}", project.installation, project.project.id);
        part.push(
            row()
                .key(format!("archived-project-{key}"))
                .flex_wrap()
                .role("group")
                .label(said.join(" · "))
                .w_full()
                .gap(12.0)
                .center_y()
                .child(
                    row().grow(1.0).shrink().min_w(TITLE).child(
                        text(said[0].clone())
                            .font(k.ty.body_medium)
                            .color(k.c.text_strong)
                            .truncate()
                            .a11y_hidden(),
                    ),
                )
                .child(cell(k, said[1..].join(" · "), 300.0))
                .child(
                    Button::new("Open")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press_tx(move |app: &mut App, tx: &mut Tx| {
                            app.open_scope(Some(scope.clone()), tx)
                        })
                        .build(k)
                        .key(format!("archived-project-open-{key}")),
                )
                .child(
                    Button::new("Restore")
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .help("Put it back in the sidebar")
                        .on_press(move |app: &mut App| {
                            app.restore_project(installation.clone(), id.clone())
                        })
                        .build(k)
                        .key(format!("archived-project-restore-{key}")),
                ),
        );
    }
    part
}

pub fn view(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let days = app.pages.archived.days();
    let note = format!(
        "Nothing here is deleted. A finished Task comes here after {days} in Done, or when you \
         archive it by hand. Open one to read it as it ended, or restore it."
    );
    let mut children = vec![
        text("Archived")
            .role("heading")
            .font(k.ty.body_medium)
            .color(k.c.text_strong),
        col()
            .w_full()
            .gap(4.0)
            .child(muted(k, note.clone()).key("archived-note").label(note))
            .child(
                row().child(
                    Button::new(format!("Change the {days}"))
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(|app: &mut App| {
                            app.open_page(Page::Settings);
                            app.pages.settings.query = TextEdit::new("Days in Done");
                        })
                        .build(k)
                        .key("archived-done-days"),
                ),
            ),
    ];
    children.extend(tasks_section(app, k, layer));
    children.extend(projects_section(app, k));
    if !app.board.notices.is_empty() {
        layer.push(crate::board::view::notices(app, k));
    }
    page("archived-page", "Archived", children)
}
