//! A Project's Backlog tab: the open issues its host reads from its Linear project or its
//! repository, each with the Task it was taken in as, or New Task to take it in.

use super::common::{Tone, muted, panel, request_id, toned};
use crate::App;
use crate::board::model::{self, Scope};
use crate::calls::CallError;
use crate::pages::project::forge_name;
use crate::shell::Page;
use collie_desktop_protocol::generated::{
    ActPayload, ActPayloadAction, BacklogItem, Capabilities, IssueIntake, IssueIntakeTag,
    LinearIntake, LinearIntakeTag, ProjectBacklogSuccess, ProjectBacklogSuccessSource as Source,
};
use rune::{El, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Spinner};
use serde_json::json;
use std::collections::HashSet;

pub const UPGRADE_SAID: &str = "Upgrade this Machine's Collie host to see its backlog";
const ISSUE: f32 = 96.0;
const STATE: f32 = 140.0;
const TASK: f32 = 220.0;
const NEW: f32 = 96.0;

#[derive(Default)]
pub struct Backlog {
    pub project: Option<Scope>,
    /// Which opening or Refresh this is, so a reply to an earlier one is dropped.
    reads: u64,
    pub capable: Option<bool>,
    pub failed: Option<String>,
    pub read: Option<ProjectBacklogSuccess>,
    /// A page is being read.
    reading: bool,
    /// The issues sent to be taken in, by ref, until the host answers.
    pub taking: HashSet<String>,
    pub refused: Option<String>,
    /// Why the page after the shown ones could not be read.
    more_failed: Option<String>,
}

impl Backlog {
    pub fn opened(app: &mut App) {
        let project = app.nav.scope.clone();
        let reads = app.pages.backlog.reads + 1;
        app.pages.backlog = Backlog {
            project: project.clone(),
            reads,
            ..Backlog::default()
        };
        let (Some(project), Some(core)) = (project, &app.core) else {
            return;
        };
        core.request(
            "capabilities",
            json!({ "installation": project.installation }),
            move |app: &mut App, read: Result<Capabilities, CallError>| {
                let state = &mut app.pages.backlog;
                if state.reads != reads {
                    return;
                }
                match read {
                    Ok(capabilities) => {
                        let capable = capabilities.project_backlog == Some(true);
                        state.capable = Some(capable);
                        if capable {
                            app.read_backlog(None);
                        }
                    }
                    Err(why) => state.failed = Some(why.0),
                }
            },
        );
    }
}

impl App {
    /// Reads the backlog from its start, or the page after `after`, appended to what is shown.
    pub fn read_backlog(&mut self, after: Option<String>) {
        let Some(project) = self.pages.backlog.project.clone() else {
            return;
        };
        let Some(core) = &self.core else { return };
        let state = &mut self.pages.backlog;
        if after.is_none() {
            state.reads += 1;
        } else {
            state.more_failed = None;
        }
        state.reading = true;
        let reads = state.reads;
        let mut payload = json!({ "installation": project.installation, "project": project.id });
        if let Some(after) = &after {
            payload["after"] = json!(after);
        }
        core.request(
            "projectBacklog",
            payload,
            move |app: &mut App, read: Result<ProjectBacklogSuccess, CallError>| {
                let state = &mut app.pages.backlog;
                if state.reads != reads {
                    return;
                }
                state.reading = false;
                match (read, state.read.as_mut().filter(|_| after.is_some())) {
                    (Ok(page), Some(shown)) => {
                        shown.items.extend(page.items);
                        shown.next = page.next;
                    }
                    (Ok(page), None) => {
                        state.read = Some(page);
                        state.failed = None;
                        state.more_failed = None;
                    }
                    (Err(why), Some(_)) => state.more_failed = Some(why.0),
                    (Err(why), None) => state.failed = Some(why.0),
                }
            },
        );
    }

    /// The next page, once the table's end comes on screen and no page is being read.
    fn backlog_end_seen(&mut self) {
        let state = &self.pages.backlog;
        let next = state.read.as_ref().and_then(|read| read.next.clone());
        if let Some(next) = next.filter(|_| !state.reading) {
            self.read_backlog(Some(next));
        }
    }

    /// Takes an issue in as a Task of the Project; the backlog is read again once the host
    /// answers, so the row links the Task it made.
    pub fn take_in(&mut self, issue: String, linear: bool) {
        let Some(project) = self.pages.backlog.project.clone() else {
            return;
        };
        if self.backlog_archived() {
            return;
        }
        let Some(core) = &self.core else { return };
        let action = if linear {
            ActPayloadAction::LinearIntake(LinearIntake {
                tag: LinearIntakeTag::LinearIntake,
                issue: issue.clone(),
                project: project.id.clone(),
            })
        } else {
            ActPayloadAction::IssueIntake(IssueIntake {
                tag: IssueIntakeTag::IssueIntake,
                issue: issue.clone(),
                project: project.id.clone(),
            })
        };
        let state = &mut self.pages.backlog;
        state.taking.insert(issue.clone());
        state.refused = None;
        let reads = state.reads;
        core.request(
            "act",
            ActPayload {
                installation: project.installation,
                action,
                request: Some(Some(request_id())),
                unsent: None,
            },
            move |app: &mut App, said: Result<String, CallError>| {
                let state = &mut app.pages.backlog;
                state.taking.remove(&issue);
                if state.reads != reads {
                    return;
                }
                match said {
                    Ok(_) => app.read_backlog(None),
                    Err(why) => state.refused = Some(why.0),
                }
            },
        );
    }

    fn sign_in_to_linear(&mut self) {
        self.open_page(Page::Settings);
        let settings = &mut self.pages.settings;
        settings.query = rune::TextEdit::new("");
        settings.only_set = false;
        settings.section = "Connections".into();
    }

    fn backlog_archived(&self) -> bool {
        self.pages
            .backlog
            .project
            .as_ref()
            .and_then(|scope| self.project_of(scope))
            .is_none_or(|(_, project)| project.archived)
    }
}

fn title(source: Option<&Source>) -> String {
    match source {
        Some(Source::Linear(linear)) => format!("Linear · {}", linear.name),
        Some(Source::Issues(issues)) => {
            format!(
                "{} issues · {}",
                forge_name(&issues.forge),
                issues.repository
            )
        }
        None => "No backlog".into(),
    }
}

fn note(source: Option<&Source>) -> &'static str {
    match source {
        Some(Source::Linear(_)) => {
            "The Linear project's open issues, read with this Machine's Linear key."
        }
        Some(Source::Issues(_)) => {
            "The repository's open issues. No Linear project is linked; link one to plan from its backlog."
        }
        None => "",
    }
}

fn cell(k: &Kit, said: impl Into<String>, w: f32) -> El {
    text(said.into())
        .font(k.ty.text_small)
        .color(k.c.text_base)
        .truncate()
        .w(w)
        .shrink()
}

fn columns(k: &Kit) -> El {
    let head = |said: &str, w: Option<f32>| {
        let label = text(said.to_string())
            .font(k.ty.small)
            .color(k.c.text_muted);
        match w {
            Some(w) => row().w(w).shrink().child(label),
            None => row().grow(1.0).min_w(0.0).child(label),
        }
    };
    row()
        .w_full()
        .gap(12.0)
        .a11y_hidden()
        .child(head("Issue", Some(ISSUE)))
        .child(head("Title", None))
        .child(head("State", Some(STATE)))
        .child(head("Task", Some(TASK)))
        .child(el().w(NEW))
}

fn item_row(k: &Kit, item: &BacklogItem, linear: bool, archived: bool, taking: bool) -> El {
    let task = match &item.task {
        Some(task) => {
            let key = model::card_key(&task.installation, &task.id);
            row()
                .w(TASK)
                .shrink()
                .key(format!("backlog-task-{}", item.r#ref))
                .role("link")
                .label(format!("Open Task {}", task.name))
                .focusable(true)
                .on_press(move |app: &mut App| app.open_card(&key))
                .child(
                    text(task.name.clone())
                        .font(k.ty.text_small)
                        .color(k.c.info.fg)
                        .truncate()
                        .a11y_hidden(),
                )
        }
        None => cell(k, "None yet", TASK).color(k.c.text_muted),
    };
    let said_task = item
        .task
        .as_ref()
        .map_or("None yet".to_string(), |task| format!("Task {}", task.name));
    let new = (item.task.is_none() && !archived).then(|| {
        let issue = item.r#ref.clone();
        Button::new(if taking { "Taking in…" } else { "New Task" })
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .disabled(taking)
            .help("Take this issue in as a Task of this Project")
            .on_press(move |app: &mut App| app.take_in(issue.clone(), linear))
            .build(k)
            .key(format!("backlog-new-{}", item.r#ref))
    });
    row()
        .key(format!("backlog-row-{}", item.r#ref))
        .role("row")
        .label(format!(
            "{} {}, {}, {said_task}",
            item.r#ref, item.title, item.state
        ))
        .w_full()
        .gap(12.0)
        .center_y()
        .child(cell(k, item.r#ref.clone(), ISSUE).a11y_hidden())
        .child(
            text(item.title.clone())
                .font(k.ty.text_small)
                .color(k.c.text_strong)
                .truncate()
                .grow(1.0)
                .min_w(0.0)
                .a11y_hidden(),
        )
        .child(cell(k, item.state.clone(), STATE).a11y_hidden())
        .child(task)
        .child(row().w(NEW).shrink().children(new))
}

fn table(k: &Kit, read: &ProjectBacklogSuccess, state: &Backlog, archived: bool) -> El {
    let linear = matches!(read.source, Some(Source::Linear(_)));
    let mut part = vec![columns(k)];
    part.extend(read.items.iter().map(|item| {
        item_row(
            k,
            item,
            linear,
            archived,
            state.taking.contains(&item.r#ref),
        )
    }));
    if let (Some(next), Some(why)) = (&read.next, &state.more_failed) {
        let said = format!("Collie could not read more: {why}");
        let next = next.clone();
        part.push(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    toned(k, said.clone(), Tone::Bad)
                        .key("backlog-more-failed")
                        .label(said),
                )
                .child(
                    Button::new("Try again")
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .on_press(move |app: &mut App| app.read_backlog(Some(next.clone())))
                        .build(k)
                        .key("backlog-more-again"),
                ),
        );
    } else if read.next.is_some() {
        part.push(
            row()
                .key("backlog-more")
                .gap(8.0)
                .center_y()
                .on_visible(|app: &mut App, on: bool, _: &mut Tx| {
                    if on {
                        app.backlog_end_seen();
                    }
                })
                .child(Spinner::new().size(12.0).build(k))
                .child(muted(k, "Reading more…")),
        );
    }
    panel(k, "backlog-table", "Open issues").children(part)
}

fn empty(k: &Kit, archived: bool) -> El {
    let said = if archived {
        "This Project has no backlog: it has no Linear project and no repository."
    } else {
        "This Project has no backlog yet. To read one, give the Project a repository, or link a Linear project."
    };
    let offers = (!archived).then(|| {
        row()
            .gap(8.0)
            .child(
                Button::new("Repository…")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .on_press(|app: &mut App| app.choose_repository())
                    .build(k)
                    .key("backlog-repository"),
            )
            .child(
                Button::new("Link Linear…")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .on_press(|app: &mut App| app.open_link_linear())
                    .build(k)
                    .key("backlog-link-linear"),
            )
    });
    col()
        .gap(10.0)
        .child(muted(k, said).key("backlog-empty").label(said))
        .children(offers)
}

fn head(k: &Kit, read: &ProjectBacklogSuccess, archived: bool) -> El {
    let source = read.source.as_ref();
    let said = title(source);
    let link = matches!(source, Some(Source::Issues(_))) && !archived;
    let sign_in =
        matches!(source, Some(Source::Linear(_))) && read.unreadable.is_some() && !archived;
    let note = note(source);
    row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(4.0)
                .child(
                    text(said.clone())
                        .key("backlog-source")
                        .role("heading")
                        .label(said)
                        .font(k.ty.body_medium)
                        .color(k.c.text_strong),
                )
                .children((!note.is_empty()).then(|| muted(k, note))),
        )
        .children(sign_in.then(|| {
            Button::new("Sign in to Linear")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .help("Give Desktop a Linear key in Settings")
                .on_press(|app: &mut App| app.sign_in_to_linear())
                .build(k)
                .key("backlog-sign-in-linear")
        }))
        .children(link.then(|| {
            Button::new("Link a Linear project")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(|app: &mut App| app.open_link_linear())
                .build(k)
                .key("backlog-link-linear")
        }))
        .child(
            Button::new("Refresh")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .help("Read the backlog again")
                .on_press(|app: &mut App| app.read_backlog(None))
                .build(k)
                .key("backlog-refresh"),
        )
}

pub fn view(app: &App, k: &Kit, _layer: &mut Vec<El>) -> El {
    let state = &app.pages.backlog;
    let archived = app.backlog_archived();
    let mut children = Vec::new();
    match (state.capable, &state.read) {
        (Some(false), _) => {
            children.push(toned(k, UPGRADE_SAID, Tone::Warn).key("backlog-upgrade"));
        }
        (_, None) if let Some(why) = &state.failed => {
            children.push(toned(k, why.clone(), Tone::Bad).key("backlog-failed"));
        }
        (_, None) => children.push(
            row()
                .gap(8.0)
                .center_y()
                .child(Spinner::new().size(12.0).build(k))
                .child(muted(k, "Reading the backlog…")),
        ),
        (_, Some(read)) => {
            children.push(head(k, read, archived));
            if let Some(why) = &state.failed {
                let said = format!(
                    "Collie could not read the backlog again: {why}. What is shown is from the last read."
                );
                children.push(
                    toned(k, said.clone(), Tone::Bad)
                        .key("backlog-stale")
                        .label(said),
                );
            }
            if let Some(why) = &state.refused {
                children.push(toned(k, why.clone(), Tone::Bad).key("backlog-refused"));
            }
            if read.source.is_none() {
                children.push(empty(k, archived));
            } else if let Some(unreadable) = &read.unreadable {
                let said = format!(
                    "Collie could not read it: {}. Fix: {}",
                    unreadable.reason, unreadable.fix
                );
                children.push(
                    toned(k, said.clone(), Tone::Warn)
                        .key("backlog-unreadable")
                        .label(said),
                );
            } else if read.items.is_empty() {
                children.push(muted(k, "No open issues.").key("backlog-none"));
            } else {
                children.push(table(k, read, state, archived));
            }
        }
    }
    col()
        .key("backlog-page")
        .label("Backlog")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(super::common::page("backlog-scroll", "Backlog", children))
}
