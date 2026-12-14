//! A Project's Backlog tab: the open issues its host reads from its Linear project or its
//! repository, each with the Task it was taken in as, or New Task to take it in.

use super::clock;
use super::common::{Tone, muted, panel, request_id, toned};
use crate::App;
use crate::board::model::{self, Scope};
use crate::calls::CallError;
use crate::pages::project::forge_name;
use crate::shell::Page;
use collie_desktop_protocol::generated::{
    ActPayload, ActPayloadAction, BacklogFinished, BacklogItem, BacklogMergeRequestState,
    BacklogMoved, BacklogSuggestion, Capabilities, Confirm, ConfirmTag, Decline, DeclineTag,
    IssueIntake, IssueIntakeTag, LinearIntake, LinearIntakeTag, LinearMoveBack, LinearMoveBackTag,
    ProjectBacklogSuccess, ProjectBacklogSuccessSource as Source, Verdict,
};
use rune::{El, Tx, col, el, row, text};
use rune_kit::{Badge, BadgeVariant, Button, ButtonVariant, Checkbox, ControlSize, Kit, Spinner};
use serde_json::json;
use std::collections::{BTreeSet, HashSet};

pub const UPGRADE_SAID: &str = "Upgrade this Machine's Collie host to see its backlog";
const ISSUE: f32 = 96.0;
const STATE: f32 = 140.0;
const TASK: f32 = 220.0;
const NEW: f32 = 96.0;
const WHY: f32 = 220.0;
const DAY_MS: f64 = 86_400_000.0;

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
    /// The host judges finished issues, so the Done row and each row's why are drawn.
    pub finished: bool,
    /// The suggestion the ticks below are for.
    ticks_of: Option<String>,
    /// The suggestion's issues left as they are, by action index.
    pub unticked: BTreeSet<usize>,
    /// A put-off suggestion drawn again by Show the suggestion.
    pub shown: bool,
    /// The Done row's replies still with the host.
    answering: usize,
    /// Which Done row batch is out, so a reply to an earlier one is dropped.
    batch: u64,
    pub done_refused: Vec<String>,
}

impl Backlog {
    fn first_page(&mut self, page: ProjectBacklogSuccess) {
        let suggested = page.suggestion.as_ref().map(|s| s.id.clone());
        if self.ticks_of != suggested {
            self.ticks_of = suggested;
            self.unticked.clear();
            self.shown = false;
        }
        self.read = Some(page);
        self.failed = None;
        self.more_failed = None;
    }

    pub fn opened(app: &mut App) {
        let project = app.nav.scope.clone();
        let reads = app.pages.backlog.reads + 1;
        let batch = app.pages.backlog.batch + 1;
        app.pages.backlog = Backlog {
            project: project.clone(),
            reads,
            batch,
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
                        state.finished = capabilities.finished_issues == Some(true);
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
                    (Ok(page), None) => state.first_page(page),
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

    fn tick_finished(&mut self, index: usize) {
        let unticked = &mut self.pages.backlog.unticked;
        if !unticked.remove(&index) {
            unticked.insert(index);
        }
    }

    fn finished_suggestion(&self) -> Option<BacklogSuggestion> {
        self.pages.backlog.read.as_ref()?.suggestion.clone()
    }

    fn move_finished(&mut self) {
        let Some(suggestion) = self.finished_suggestion() else {
            return;
        };
        if suggestion.put_off == Some(true) {
            return self.move_put_off(&suggestion);
        }
        let Some(confirm) = confirm(suggestion, &self.pages.backlog.unticked) else {
            return;
        };
        self.done_act(vec![confirm]);
    }

    /// A declined suggestion cannot be confirmed, so the host is asked to suggest it again
    /// and the new one is confirmed with the same issues left out.
    fn move_put_off(&mut self, suggestion: &BacklogSuggestion) {
        let left: Vec<String> = self
            .pages
            .backlog
            .unticked
            .iter()
            .filter_map(|&index| suggestion.issues.get(index).cloned())
            .collect();
        let Some(batch) = self.done_batch(1) else {
            return;
        };
        let (Some(project), Some(core)) = (&self.pages.backlog.project, &self.core) else {
            return;
        };
        core.request(
            "projectBacklog",
            json!({ "installation": project.installation, "project": project.id, "again": true }),
            move |app: &mut App, read: Result<ProjectBacklogSuccess, CallError>| {
                let state = &mut app.pages.backlog;
                if state.batch != batch {
                    return;
                }
                let page = match read {
                    Ok(page) => page,
                    Err(why) => {
                        state.answering = 0;
                        state.done_refused.push(why.0);
                        return;
                    }
                };
                state.reads += 1;
                state.reading = false;
                let fresh = page.suggestion.clone().filter(|s| s.put_off != Some(true));
                state.first_page(page);
                let Some(fresh) = fresh else {
                    state.answering = 0;
                    return;
                };
                state.unticked = fresh
                    .issues
                    .iter()
                    .enumerate()
                    .filter(|(_, r#ref)| left.contains(r#ref))
                    .map(|(index, _)| index)
                    .collect();
                match confirm(fresh, &state.unticked) {
                    Some(confirm) => app.done_send(batch, confirm),
                    None => state.answering = 0,
                }
            },
        );
    }

    fn not_now(&mut self) {
        let Some(suggestion) = self.finished_suggestion() else {
            return;
        };
        self.done_act(vec![ActPayloadAction::Decline(Decline {
            tag: DeclineTag::Decline,
            proposal: suggestion.id,
            hash: suggestion.hash,
        })]);
    }

    fn undo_moved(&mut self) {
        let Some(moved) = self
            .pages
            .backlog
            .read
            .as_ref()
            .and_then(|read| read.moved.clone())
        else {
            return;
        };
        let back = moved
            .issues
            .into_iter()
            .filter(|issue| issue.can_move_back)
            .map(|issue| {
                ActPayloadAction::LinearMoveBack(LinearMoveBack {
                    tag: LinearMoveBackTag::LinearMoveBack,
                    issue: issue.id,
                })
            })
            .collect();
        self.done_act(back);
    }

    /// Starts a batch of `replies`, unless one is out or the Project is archived.
    fn done_batch(&mut self, replies: usize) -> Option<u64> {
        if replies == 0 || self.core.is_none() || self.backlog_archived() {
            return None;
        }
        let state = &mut self.pages.backlog;
        if state.project.is_none() || state.answering > 0 {
            return None;
        }
        state.batch += 1;
        state.answering = replies;
        state.done_refused.clear();
        Some(state.batch)
    }

    fn done_act(&mut self, actions: Vec<ActPayloadAction>) {
        let Some(batch) = self.done_batch(actions.len()) else {
            return;
        };
        for action in actions {
            self.done_send(batch, action);
        }
    }

    /// The backlog is read again once the batch's last reply is in.
    fn done_send(&self, batch: u64, action: ActPayloadAction) {
        let (Some(project), Some(core)) = (&self.pages.backlog.project, &self.core) else {
            return;
        };
        core.request(
            "act",
            ActPayload {
                installation: project.installation.clone(),
                action,
                request: Some(Some(request_id())),
                unsent: None,
            },
            move |app: &mut App, said: Result<String, CallError>| {
                let state = &mut app.pages.backlog;
                if state.batch != batch {
                    return;
                }
                state.answering = state.answering.saturating_sub(1);
                if let Err(why) = said {
                    state.done_refused.push(why.0);
                }
                if state.answering == 0 {
                    app.read_backlog(None);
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

/// Confirms the suggestion with the `unticked` indices left out, unless that is all of it.
fn confirm(suggestion: BacklogSuggestion, unticked: &BTreeSet<usize>) -> Option<ActPayloadAction> {
    let skip: Vec<i64> = unticked.iter().map(|&index| index as i64).collect();
    (skip.len() < suggestion.issues.len()).then(|| {
        ActPayloadAction::Confirm(Confirm {
            tag: ConfirmTag::Confirm,
            proposal: suggestion.id,
            hash: suggestion.hash,
            text: None,
            skip: (!skip.is_empty()).then_some(skip),
        })
    })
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

fn columns(k: &Kit, action: f32) -> El {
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
        .child(el().w(action))
}

fn item_row(
    k: &Kit,
    item: &BacklogItem,
    (linear, archived, taking): (bool, bool, bool),
    why: Option<&str>,
    action: f32,
) -> El {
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
    let why = why.map(|why| {
        muted(k, why.to_string())
            .truncate()
            .key(format!("backlog-why-{}", item.r#ref))
            .label(why.to_string())
    });
    let new = (item.task.is_none() && !archived && why.is_none()).then(|| {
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
        .child(row().w(action).shrink().children(why).children(new))
}

fn table<'a>(k: &Kit, read: &'a ProjectBacklogSuccess, state: &Backlog, archived: bool) -> El {
    let linear = matches!(read.source, Some(Source::Linear(_)));
    let why = |item: &'a BacklogItem| -> Option<&'a str> {
        let finished = item.finished.as_ref().filter(|_| state.finished)?;
        Some(finished.why.as_str())
    };
    let action = if read.items.iter().any(|item| why(item).is_some()) {
        WHY
    } else {
        NEW
    };
    let mut part = vec![columns(k, action)];
    part.extend(read.items.iter().map(|item| {
        let taking = state.taking.contains(&item.r#ref);
        item_row(k, item, (linear, archived, taking), why(item), action)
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

fn evidence(finished: &BacklogFinished) -> Vec<String> {
    let merged = finished
        .mrs
        .iter()
        .any(|mr| mr.state != BacklogMergeRequestState::Open);
    let tag = finished.mrs.iter().find_map(|mr| {
        mr.tag
            .clone()
            .filter(|_| mr.state == BacklogMergeRequestState::Tagged)
    });
    let in_prod = finished
        .mrs
        .iter()
        .any(|mr| mr.state == BacklogMergeRequestState::InProd);
    let mut chips = Vec::new();
    if merged {
        chips.push("Merge request merged".to_string());
    }
    if finished.verdict != Verdict::Finished {
        chips.push(finished.why.clone());
    } else if let Some(tag) = tag {
        chips.push(format!("Released in {tag}"));
    } else if in_prod {
        chips.push("In production".into());
    }
    if !finished.going {
        chips.push("No Run going".into());
    }
    chips
}

fn issues(n: usize) -> String {
    format!("{n} issue{}", if n == 1 { "" } else { "s" })
}

/// Each destination state with the refs bound for it, in the order first named.
fn bound<'a>(pairs: impl Iterator<Item = (&'a str, &'a str)>) -> Vec<(&'a str, Vec<&'a str>)> {
    let mut groups: Vec<(&str, Vec<&str>)> = Vec::new();
    for (r#ref, to) in pairs {
        match groups.iter_mut().find(|(state, _)| *state == to) {
            Some((_, refs)) => refs.push(r#ref),
            None => groups.push((to, vec![r#ref])),
        }
    }
    groups
}

fn said_bound(groups: &[(&str, Vec<&str>)]) -> String {
    groups
        .iter()
        .map(|(to, refs)| format!("{} to {to}", refs.join(", ")))
        .collect::<Vec<_>>()
        .join("; ")
}

/// The suggestion's issues with the state each moves to; an older host names only one.
fn destinations(suggestion: &BacklogSuggestion) -> impl Iterator<Item = (usize, &str, &str)> {
    suggestion.issues.iter().enumerate().map(|(index, r#ref)| {
        let to = suggestion
            .states
            .as_ref()
            .and_then(|states| states.get(index))
            .unwrap_or(&suggestion.state);
        (index, r#ref.as_str(), to.as_str())
    })
}

fn done_issue(
    k: &Kit,
    read: &ProjectBacklogSuccess,
    (index, r#ref): (usize, &str),
    ticked: bool,
    archived: bool,
) -> El {
    let item = read.items.iter().find(|item| item.r#ref == r#ref);
    let title = item.map_or(String::new(), |item| item.title.clone());
    let chips = item
        .and_then(|item| item.finished.as_ref())
        .map(evidence)
        .unwrap_or_default();
    row()
        .key(format!("done-issue-{ref}"))
        .role("row")
        .label(format!("{ref} {title}: {}", chips.join(", ")))
        .w_full()
        .gap(10.0)
        .center_y()
        .child(
            Checkbox::new(ticked)
                .label(r#ref.to_string())
                .disabled(archived)
                .on_toggle(move |app: &mut App| app.tick_finished(index))
                .build(k)
                .key(format!("done-tick-{ref}")),
        )
        .child(
            text(title)
                .font(k.ty.text_small)
                .color(k.c.text_strong)
                .truncate()
                .grow(1.0)
                .min_w(0.0)
                .a11y_hidden(),
        )
        .children(chips.into_iter().map(|chip| {
            Badge::new(chip)
                .variant(BadgeVariant::Subtle)
                .build(k)
                .a11y_hidden()
        }))
}

/// The row that asks to move the finished issues in Linear, or says it was put off.
fn done_row(
    k: &Kit,
    read: &ProjectBacklogSuccess,
    suggestion: &BacklogSuggestion,
    state: &Backlog,
    archived: bool,
) -> El {
    let n = suggestion.issues.len();
    let put_off = suggestion.put_off == Some(true);
    if put_off && !state.shown {
        let said = format!(
            "{} look{} finished. You said not now.",
            issues(n),
            if n == 1 { "s" } else { "" }
        );
        return row()
            .gap(8.0)
            .center_y()
            .child(muted(k, said.clone()).key("done-put-off").label(said))
            .child(
                Button::new("Show the suggestion")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|app: &mut App| app.pages.backlog.shown = true)
                    .build(k)
                    .key("done-show"),
            );
    }
    let groups = bound(destinations(suggestion).map(|(_, r#ref, to)| (r#ref, to)));
    let title = match groups.as_slice() {
        [(to, _)] if n == 1 => format!("1 issue looks finished. Move it to {to} in Linear?"),
        [(to, _)] => format!("{n} issues look finished. Move them to {to} in Linear?"),
        _ => format!(
            "{} look{} finished. Move {} in Linear?",
            issues(n),
            if n == 1 { "s" } else { "" },
            said_bound(&groups)
        ),
    };
    let mut part = vec![
        text(title.clone())
            .key("done-title")
            .role("heading")
            .label(title.clone())
            .font(k.ty.body_medium)
            .color(k.c.text_strong),
        muted(
            k,
            "Collie suggests this once the change is in production. Nothing moves until you say so.",
        ),
    ];
    part.extend(suggestion.issues.iter().enumerate().map(|(index, r#ref)| {
        let ticked = !state.unticked.contains(&index);
        done_issue(k, read, (index, r#ref), ticked, archived)
    }));
    let waiting: Vec<&str> = read
        .items
        .iter()
        .filter(|item| {
            item.finished.as_ref().is_some_and(|finished| {
                finished.verdict == Verdict::Waits
                    && finished
                        .mrs
                        .iter()
                        .any(|mr| mr.state == BacklogMergeRequestState::Merged)
            })
        })
        .map(|item| item.r#ref.as_str())
        .collect();
    if !waiting.is_empty() {
        let said = format!("Merged, waiting for production: {}", waiting.join(", "));
        part.push(muted(k, said.clone()).key("done-waiting").label(said));
    }
    if !archived {
        let left = state.unticked.len();
        let moving = bound(
            destinations(suggestion)
                .filter(|(index, _, _)| !state.unticked.contains(index))
                .map(|(_, r#ref, to)| (r#ref, to)),
        );
        let move_said = match moving.as_slice() {
            [] => format!("Move 0 to {}", suggestion.state),
            [(to, refs)] => format!("Move {} to {to}", refs.len()),
            _ => format!(
                "Move {}",
                moving
                    .iter()
                    .map(|(to, refs)| format!("{} to {to}", refs.len()))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        };
        let busy = state.answering > 0;
        let left_said = (left > 0).then(|| {
            let said = if left == 1 {
                "1 left as it is".to_string()
            } else {
                format!("{left} left as they are")
            };
            muted(k, said.clone()).key("done-left").label(said)
        });
        part.push(
            row()
                .gap(8.0)
                .center_y()
                .child(el().grow(1.0).children(left_said))
                .children((!put_off).then(|| {
                    Button::new("Not now")
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .disabled(busy)
                        .on_press(|app: &mut App| app.not_now())
                        .build(k)
                        .key("done-not-now")
                }))
                .child(
                    Button::new(move_said)
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .disabled(busy || moving.is_empty())
                        .on_press(|app: &mut App| app.move_finished())
                        .build(k)
                        .key("done-move"),
                ),
        );
    }
    panel(k, "done-row", title).children(part)
}

/// What the newest move did, with Undo, while it is less than a day old.
/// `busy` is None where nothing may be changed, as on an archived Project.
fn receipt(k: &Kit, moved: &BacklogMoved, now: f64, busy: Option<bool>) -> Option<El> {
    let at = clock::epoch_ms(&moved.at)?;
    if now - at >= DAY_MS {
        return None;
    }
    let groups = bound(moved.issues.iter().map(|one| {
        let to = one.state.as_deref().unwrap_or(&moved.state);
        (one.r#ref.as_str(), to)
    }));
    let (n, ago) = (issues(moved.issues.len()), clock::ago(&moved.at, now));
    let said = match groups.as_slice() {
        [(to, refs)] => format!("Moved {n} to {to} in Linear {ago}: {}", refs.join(", ")),
        _ => format!("Moved {n} in Linear {ago}: {}", said_bound(&groups)),
    };
    let stuck: Vec<&str> = moved
        .issues
        .iter()
        .filter(|one| !one.can_move_back)
        .map(|one| one.r#ref.as_str())
        .collect();
    let undo = (busy.is_some() && moved.issues.iter().any(|one| one.can_move_back)).then(|| {
        Button::new("Undo")
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .disabled(busy == Some(true))
            .on_press(|app: &mut App| app.undo_moved())
            .build(k)
            .key("done-undo")
    });
    let stuck = (!stuck.is_empty()).then(|| {
        let said = format!("{} can no longer be moved back.", stuck.join(", "));
        muted(k, said.clone()).key("done-not-back").label(said)
    });
    Some(
        col()
            .gap(4.0)
            .child(
                row()
                    .gap(8.0)
                    .center_y()
                    .child(
                        toned(k, said.clone(), Tone::Ok)
                            .key("done-receipt")
                            .label(said),
                    )
                    .children(undo),
            )
            .children(stuck),
    )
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
            if state.finished {
                let busy = (!archived).then_some(state.answering > 0);
                children.extend(
                    read.moved
                        .as_ref()
                        .and_then(|moved| receipt(k, moved, app.board.now(), busy)),
                );
                children.extend(state.done_refused.iter().enumerate().map(|(at, why)| {
                    toned(k, why.clone(), Tone::Bad)
                        .key(format!("done-refused-{at}"))
                        .label(why.clone())
                }));
                children.extend(
                    read.suggestion
                        .as_ref()
                        .map(|suggestion| done_row(k, read, suggestion, state, archived)),
                );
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
