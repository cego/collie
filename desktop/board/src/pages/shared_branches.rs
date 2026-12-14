//! A Project's Shared branches tab: each shared branch its host reads, with its Tasks, how far
//! behind its target it is, and its final merge request.

use super::common::{Tone, heading, muted, panel, request_id, toned};
use crate::App;
use crate::board::cards::read_mr_ref;
use crate::board::model::{self, Scope};
use crate::calls::CallError;
use crate::shell::Page;
use collie_desktop_protocol::generated::{
    ActPayload, ActPayloadAction, Capabilities, ProjectSharedBranch, ProjectSharedBranchTag,
    SharedBranchRead, SharedBranchTaskState, SharedBranchTrial, SharedBranches as Read,
};
use rune::{El, TextEdit, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog as Modal, Kit, Spinner, TextInput};
use serde_json::json;
use std::collections::HashMap;

const UPGRADE_SAID: &str = "Upgrade this Machine's Collie host to see its shared branches";
const NO_REPOSITORY_SAID: &str =
    "Give this Project a repository first: a shared branch is a branch in it.";

pub struct NewShared {
    request: Option<String>,
    name: TextEdit,
    branch: Option<TextEdit>,
    sending: bool,
    refused: Option<String>,
}

pub enum Asked {
    Merge(usize),
    Final(usize),
    New(Box<NewShared>),
}

#[derive(Default)]
pub struct SharedBranches {
    pub project: Option<Scope>,
    /// Which opening or reading this is, so a reply to an earlier one is dropped.
    reads: u64,
    pub capable: Option<bool>,
    pub failed: Option<String>,
    pub read: Option<Read>,
    /// The repository `read` is of: a start goes there.
    repository: Option<String>,
    pub asked: Option<Asked>,
}

/// The branch the host names a shared branch called `name` when none is given.
pub fn branch_of(name: &str) -> String {
    let lower = name.to_lowercase();
    let dashed: String = lower
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let full = dashed
        .split('-')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let cut: String = full.chars().take(60).collect();
    let cut = cut.trim_end_matches('-');
    format!("feature/{}", if cut.is_empty() { "run" } else { cut })
}

impl SharedBranches {
    pub fn opened(app: &mut App) {
        let project = app.nav.scope.clone();
        let reads = app.pages.shared.reads + 1;
        app.pages.shared = SharedBranches {
            project: project.clone(),
            reads,
            ..SharedBranches::default()
        };
        let (Some(project), Some(core)) = (project, &app.core) else {
            return;
        };
        core.request(
            "capabilities",
            json!({ "installation": project.installation }),
            move |app: &mut App, read: Result<Capabilities, CallError>| {
                let state = &mut app.pages.shared;
                if state.reads != reads {
                    return;
                }
                match read {
                    Ok(capabilities) => {
                        let capable = capabilities.shared_branches == Some(true);
                        state.capable = Some(capable);
                        if capable && app.shared_repository().is_some() {
                            app.read_shared();
                        }
                    }
                    Err(why) => state.failed = Some(why.0),
                }
            },
        );
    }
}

impl App {
    fn shared_project(&self) -> Option<&collie_desktop_protocol::generated::Project> {
        let scope = self.pages.shared.project.as_ref()?;
        self.project_of(scope).map(|(_, project)| project)
    }

    fn shared_repository(&self) -> Option<String> {
        self.shared_project()?.repository.clone()
    }

    pub fn read_shared(&mut self) {
        let Some(project) = self.pages.shared.project.clone() else {
            return;
        };
        let repository = self.shared_repository();
        let Some(core) = &self.core else { return };
        let state = &mut self.pages.shared;
        state.repository = repository;
        state.reads += 1;
        let reads = state.reads;
        core.request(
            "sharedBranches",
            json!({ "installation": project.installation, "project": project.id }),
            move |app: &mut App, read: Result<Read, CallError>| {
                let state = &mut app.pages.shared;
                if state.reads != reads {
                    return;
                }
                match read {
                    Ok(read) => {
                        state.read = Some(read);
                        state.failed = None;
                    }
                    Err(why) => state.failed = Some(why.0),
                }
            },
        );
    }

    /// Starts `shared-branch` on the asked branch, with `final` for its final merge request.
    fn start_shared(&mut self, at: usize, last: bool) {
        self.pages.shared.asked = None;
        let (Some(project), Some(repository)) = (
            self.pages.shared.project.clone(),
            self.pages.shared.repository.clone(),
        ) else {
            return;
        };
        let Some(branch) = self
            .pages
            .shared
            .read
            .as_ref()
            .and_then(|read| read.branches.get(at))
            .map(|one| one.branch.clone())
        else {
            return;
        };
        let mut input = json!({ "workspace": repository, "shared": branch });
        if last {
            input["final"] = json!("true");
        }
        self.act(
            &project.installation,
            json!({ "_tag": "Start", "workflow": "shared-branch", "input": input }),
            None,
        );
    }

    /// A Project given another repository is read again; nothing starts on the old read.
    pub fn shared_heard(&mut self) {
        if self.pages.shared.capable != Some(true) {
            return;
        }
        let now = self.shared_repository();
        let state = &mut self.pages.shared;
        if now == state.repository {
            return;
        }
        state.reads += 1;
        state.read = None;
        state.failed = None;
        state.repository = None;
        state.asked = None;
        if now.is_some() {
            self.read_shared();
        }
    }

    fn open_shared_task(&mut self, key: &str) {
        self.open_card(key);
        if self.record.open.is_some() {
            self.nav.page = Page::Board;
            self.nav.returns_to = Some(Page::SharedBranches);
        }
    }

    fn open_new_shared(&mut self) {
        let mut name = TextEdit::new("");
        name.focused = true;
        self.pages.shared.asked = Some(Asked::New(Box::new(NewShared {
            request: None,
            name,
            branch: None,
            sending: false,
            refused: None,
        })));
    }

    fn change_shared_branch(&mut self) {
        if let Some(Asked::New(new)) = &mut self.pages.shared.asked {
            new.branch = Some(TextEdit::new(branch_of(new.name.text.trim())));
        }
    }

    fn create_shared(&mut self) {
        let Some(project) = self.pages.shared.project.clone() else {
            return;
        };
        let Some(core) = &self.core else { return };
        let Some(Asked::New(new)) = &mut self.pages.shared.asked else {
            return;
        };
        let NewShared {
            request: asked,
            name,
            branch,
            sending,
            refused,
        } = &mut **new;
        let named = name.text.trim().to_string();
        if named.is_empty() || *sending {
            return;
        }
        let branch = branch
            .as_ref()
            .map(|edit| edit.text.trim().to_string())
            .filter(|given| !given.is_empty() && *given != branch_of(&named));
        *sending = true;
        *refused = None;
        let request = request_id();
        *asked = Some(request.clone());
        core.request(
            "act",
            ActPayload {
                installation: project.installation.clone(),
                action: ActPayloadAction::ProjectSharedBranch(ProjectSharedBranch {
                    tag: ProjectSharedBranchTag::ProjectSharedBranch,
                    project: project.id.clone(),
                    name: named,
                    branch,
                }),
                request: Some(Some(request.clone())),
                unsent: None,
            },
            move |app: &mut App, said: Result<String, CallError>| {
                let state = &mut app.pages.shared;
                let mine = match &mut state.asked {
                    Some(Asked::New(new)) if new.request.as_deref() == Some(&request) => Some(new),
                    _ => None,
                };
                match said {
                    Ok(_) => {
                        if mine.is_some() {
                            state.asked = None;
                        }
                        if state.project.as_ref() == Some(&project)
                            && state.capable == Some(true)
                            && app.shared_repository().is_some()
                        {
                            app.read_shared();
                        }
                    }
                    Err(why) => {
                        if let Some(new) = mine {
                            new.sending = false;
                            new.refused = Some(why.0);
                        }
                    }
                }
            },
        );
    }
}

fn close(app: &mut App) {
    app.pages.shared.asked = None;
}

fn name_edit(app: &mut App) -> &mut TextEdit {
    match &mut app.pages.shared.asked {
        Some(Asked::New(new)) => &mut new.name,
        _ => unreachable!("a New shared branch dialog is open"),
    }
}

fn branch_edit(app: &mut App) -> &mut TextEdit {
    match &mut app.pages.shared.asked {
        Some(Asked::New(new)) => new
            .branch
            .as_mut()
            .expect("a New shared branch dialog shows its branch"),
        _ => unreachable!("a New shared branch dialog shows its branch"),
    }
}

fn plural(n: usize, one: &str) -> String {
    if n == 1 {
        format!("1 {one}")
    } else {
        format!("{n} {one}s")
    }
}

fn merged_count(one: &SharedBranchRead) -> usize {
    one.tasks
        .iter()
        .filter(|task| task.state == SharedBranchTaskState::Merged)
        .count()
}

fn behind_count(one: &SharedBranchRead) -> Option<usize> {
    one.behind
        .as_ref()
        .map(|behind| behind.count.max(0) as usize)
}

fn tick(k: &Kit, key: String, on: bool, said: String) -> El {
    row()
        .key(key)
        .role("checkbox")
        .label(said.clone())
        .checked(on)
        .gap(8.0)
        .center_y()
        .child(
            text(if on { "✓" } else { "○" })
                .font(k.ty.text_small)
                .color(if on { k.c.success.fg } else { k.c.text_faint })
                .a11y_hidden(),
        )
        .child(
            text(said)
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .a11y_hidden(),
        )
}

fn tasks_part(
    k: &Kit,
    at: usize,
    one: &SharedBranchRead,
    installation: &str,
    names: &HashMap<String, String>,
) -> El {
    let merged = format!("{} of {} merged in", merged_count(one), one.tasks.len());
    let mut part = panel(k, format!("shared-{at}-tasks"), "Tasks merging into it").child(
        row()
            .w_full()
            .center_y()
            .child(heading(k, "Tasks merging into it").grow(1.0))
            .child(
                text(merged.clone())
                    .label(merged)
                    .font(k.ty.small)
                    .color(k.c.text_muted),
            ),
    );
    if one.tasks.is_empty() {
        part = part.child(muted(k, "No Task merges into it yet."));
    }
    for task in &one.tasks {
        let name = names.get(&task.task).cloned().unwrap_or(task.task.clone());
        let state = match task.state {
            SharedBranchTaskState::Merged => "merged in",
            SharedBranchTaskState::Open => "open",
            SharedBranchTaskState::None => "no merge request yet",
        };
        let mr = task
            .mr
            .as_deref()
            .map(|mr| read_mr_ref(mr).map_or(mr.to_string(), |r| r.short()));
        let said = [Some(name.clone()), Some(state.to_string()), mr.clone()]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(", ");
        let key = model::card_key(installation, &task.task);
        part = part.child(
            row()
                .key(format!("shared-{at}-task-{}", task.task))
                .role("link")
                .label(said)
                .focusable(true)
                .on_press(move |app: &mut App| app.open_shared_task(&key))
                .w_full()
                .gap(12.0)
                .center_y()
                .child(
                    text(name)
                        .font(k.ty.text_small)
                        .color(k.c.info.fg)
                        .truncate()
                        .grow(1.0)
                        .min_w(0.0)
                        .a11y_hidden(),
                )
                .child(
                    text(state)
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .a11y_hidden(),
                )
                .children(mr.map(|mr| {
                    text(mr)
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .a11y_hidden()
                })),
        );
    }
    part
}

fn current_part(k: &Kit, at: usize, one: &SharedBranchRead, live: bool) -> El {
    let mut part = panel(k, format!("shared-{at}-current"), "Keeping it current")
        .child(heading(k, "Keeping it current"));
    let current = one.behind.as_ref().is_some_and(|behind| behind.count == 0);
    if current {
        return part.child(toned(
            k,
            format!("Up to date with {}", one.target),
            Tone::Ok,
        ));
    }
    if let Some(behind) = &one.behind {
        part = part.child(toned(
            k,
            format!(
                "{} behind {}",
                plural(behind.count.max(0) as usize, "commit"),
                one.target
            ),
            Tone::Warn,
        ));
        part = part.children(behind.commits.iter().map(|commit| {
            let sha: String = commit.sha.chars().take(7).collect();
            let said = format!("{sha} {}", commit.subject);
            text(said.clone())
                .label(said)
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .truncate()
                .w_full()
        }));
    }
    part = part.child(match &one.trial {
        SharedBranchTrial::Conflicts(conflicts) => {
            let said = format!(
                "A trial merge found {}: {}",
                plural(conflicts.files.len(), "conflicting file"),
                conflicts.files.join(", ")
            );
            toned(k, said.clone(), Tone::Bad)
                .key(format!("shared-{at}-conflicts"))
                .label(said)
        }
        SharedBranchTrial::Unavailable(why) => toned(
            k,
            format!("Collie could not try the merge: {}", why.why),
            Tone::Warn,
        ),
        _ => muted(k, "A trial merge found no conflicts."),
    });
    if live {
        part = part.child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    Button::new(format!("Merge {} in…", one.target))
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .on_press(move |app: &mut App| {
                            app.pages.shared.asked = Some(Asked::Merge(at))
                        })
                        .build(k)
                        .key(format!("shared-{at}-merge")),
                )
                .child(muted(
                    k,
                    "A merge commit. Never a rebase, never a force push.",
                )),
        );
    }
    part
}

fn final_part(k: &Kit, at: usize, one: &SharedBranchRead, installation: &str, live: bool) -> El {
    let merged = merged_count(one);
    let behind = behind_count(one);
    let final_open = one.r#final.as_ref().is_some_and(|last| last.mr.is_some());
    let mut part = panel(k, format!("shared-{at}-final-part"), "Final merge request")
        .child(heading(k, "Final merge request"))
        .child(tick(
            k,
            format!("shared-{at}-every-merged"),
            merged == one.tasks.len(),
            format!("Every Task merged in · {merged} of {}", one.tasks.len()),
        ))
        .child(tick(
            k,
            format!("shared-{at}-up-to-date"),
            behind == Some(0),
            format!("Up to date with {}", one.target),
        ))
        .child(tick(
            k,
            format!("shared-{at}-final-open"),
            final_open,
            "Final merge request open".into(),
        ));
    if let Some(last) = &one.r#final {
        let key = model::card_key(installation, &last.task);
        part = part.child(
            Button::new("Open its Task")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(move |app: &mut App| app.open_shared_task(&key))
                .build(k)
                .key(format!("shared-{at}-final-task")),
        );
    }
    if live && !final_open {
        part = part.child(
            Button::new("Open the final merge request…")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(move |app: &mut App| app.pages.shared.asked = Some(Asked::Final(at)))
                .build(k)
                .key(format!("shared-{at}-final")),
        );
    }
    part.child(muted(
        k,
        "It becomes a Task of its own, where Release and Stage happen; never from the Tasks that merge into the branch.",
    ))
}

fn branch_section(
    k: &Kit,
    at: usize,
    one: &SharedBranchRead,
    installation: &str,
    names: &HashMap<String, String>,
    live: bool,
) -> El {
    let route = format!("{} → {}", one.branch, one.target);
    let created = format!(
        "created {}",
        one.created_at.chars().take(10).collect::<String>()
    );
    col()
        .key(format!("shared-{at}"))
        .role("group")
        .label(format!("Shared branch {}", one.name))
        .w_full()
        .gap(10.0)
        .child(
            row()
                .w_full()
                .gap(10.0)
                .center_y()
                .child(
                    text(one.name.clone())
                        .role("heading")
                        .label(one.name.clone())
                        .font(k.ty.body_medium)
                        .color(k.c.text_strong),
                )
                .child(
                    text(route.clone())
                        .label(route)
                        .font(k.ty.mono)
                        .color(k.c.text_base),
                )
                .child(
                    text(created.clone())
                        .label(created)
                        .font(k.ty.small)
                        .color(k.c.text_muted),
                ),
        )
        .child(tasks_part(k, at, one, installation, names))
        .child(current_part(k, at, one, live))
        .child(final_part(k, at, one, installation, live))
}

fn new_button(k: &Kit, key: &str) -> El {
    Button::new("New shared branch")
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Small)
        .on_press(App::open_new_shared)
        .build(k)
        .key(key.to_string())
}

fn dialog(app: &App, k: &Kit, layer: &mut Vec<El>) {
    let state = &app.pages.shared;
    let Some(asked) = &state.asked else { return };
    let branch_at = |at: &usize| state.read.as_ref().and_then(|read| read.branches.get(*at));
    match asked {
        Asked::Merge(at) => {
            let Some(one) = branch_at(at) else { return };
            let at = *at;
            let mut body = col().gap(12.0).padding(16.0).pt(0.0).child(muted(
                k,
                format!(
                    "Collie merges {} into {} with a merge commit and pushes it. It never rebases and never force-pushes, so the Tasks' merge requests into the branch keep their history.",
                    one.target, one.branch
                ),
            ));
            if let SharedBranchTrial::Conflicts(conflicts) = &one.trial {
                body = body.child(toned(
                    k,
                    format!(
                        "{} conflict: {}. A builder finishes the conflict in a Run on the branch, and nothing is pushed until the branch's checks pass.",
                        plural(conflicts.files.len(), "file"),
                        conflicts.files.join(", ")
                    ),
                    Tone::Warn,
                ));
            }
            body = body.child(
                row().w_full().justify_end().child(
                    Button::new(format!("Merge {} in", one.target))
                        .variant(ButtonVariant::Contrast)
                        .on_press(move |app: &mut App| app.start_shared(at, false))
                        .build(k)
                        .key("shared-merge-confirm"),
                ),
            );
            Modal::new(
                "shared-merge",
                format!("Merge {} into {}", one.target, one.branch),
            )
            .open(true)
            .fit()
            .child(body)
            .on_close(close)
            .build(collie_desktop_theme::dialog(k.dark), layer);
        }
        Asked::Final(at) => {
            let Some(one) = branch_at(at) else { return };
            let at = *at;
            let open = one.tasks.len() - merged_count(one);
            let behind = behind_count(one).unwrap_or(0);
            let readiness = if one.ready {
                format!(
                    "Every Task is merged in and the branch is up to date with {}.",
                    one.target
                )
            } else {
                let mut missing = Vec::new();
                if open > 0 {
                    missing.push(format!(
                        "{} still open",
                        if open == 1 {
                            "1 Task is".to_string()
                        } else {
                            format!("{open} Tasks are")
                        }
                    ));
                }
                if behind > 0 {
                    missing.push(format!(
                        "it is {} behind {}",
                        plural(behind, "commit"),
                        one.target
                    ));
                }
                if one.behind.is_none() {
                    missing.push(format!(
                        "Collie could not tell how far behind {} it is",
                        one.target
                    ));
                }
                format!(
                    "The branch is not ready yet: {}. The merge request opens anyway, and nothing merges until you say go.",
                    missing.join(" and ")
                )
            };
            let body = col()
                .gap(12.0)
                .padding(16.0)
                .pt(0.0)
                .child(muted(
                    k,
                    format!(
                        "Collie opens one merge request from {} into {}, on a Task of its own with Review & test, checks and Release.",
                        one.branch, one.target
                    ),
                ))
                .child(
                    toned(k, readiness.clone(), if one.ready { Tone::Ok } else { Tone::Warn })
                        .key("shared-final-readiness")
                        .label(readiness),
                )
                .child(
                    row().w_full().justify_end().child(
                        Button::new("Open the merge request")
                            .variant(ButtonVariant::Contrast)
                            .on_press(move |app: &mut App| app.start_shared(at, true))
                            .build(k)
                            .key("shared-final-confirm"),
                    ),
                );
            Modal::new("shared-final", "Open the final merge request".to_string())
                .open(true)
                .fit()
                .child(body)
                .on_close(close)
                .build(collie_desktop_theme::dialog(k.dark), layer);
        }
        Asked::New(new) => {
            let NewShared {
                name,
                branch,
                request: _,
                sending,
                refused,
            } = &**new;
            let empty = name.text.trim().is_empty();
            let mut body = col().gap(12.0).padding(16.0).pt(0.0).child(
                TextInput::new(name)
                    .label("Name")
                    .placeholder("Checkout v2")
                    .width(None)
                    .on_edit(name_edit)
                    .on_submit(|app: &mut App, _: &mut Tx| app.create_shared())
                    .build(k)
                    .key("shared-new-name"),
            );
            body = match branch {
                Some(branch) => body.child(
                    TextInput::new(branch)
                        .label("Branch")
                        .width(None)
                        .on_edit(branch_edit)
                        .on_submit(|app: &mut App, _: &mut Tx| app.create_shared())
                        .build(k)
                        .key("shared-new-branch"),
                ),
                None => body.child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .child(
                            text("Its branch is made from the name.")
                                .font(k.ty.small)
                                .color(k.c.text_muted),
                        )
                        .child(
                            Button::new("Change…")
                                .variant(ButtonVariant::Ghost)
                                .control_size(ControlSize::Small)
                                .disabled(empty)
                                .on_press(App::change_shared_branch)
                                .build(k)
                                .key("shared-new-change"),
                        ),
                ),
            };
            if let Some(why) = refused {
                body = body.child(toned(k, why.clone(), Tone::Bad).key("shared-new-refused"));
            }
            body = body.child(
                row().w_full().justify_end().child(
                    Button::new(if *sending {
                        "Creating…"
                    } else {
                        "Create the branch"
                    })
                    .variant(ButtonVariant::Contrast)
                    .disabled(empty || *sending)
                    .on_press(App::create_shared)
                    .build(k)
                    .key("shared-new-create"),
                ),
            );
            Modal::new("shared-new-dialog", "New shared branch".to_string())
                .description("Tasks merge into this branch instead of the default branch. One final merge request then takes it there.")
                .open(true)
                .fit()
                .child(body)
                .on_close(close)
                .build(collie_desktop_theme::dialog(k.dark), layer);
        }
    }
}

pub fn view(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let state = &app.pages.shared;
    let project = app.shared_project();
    let live = project.is_some_and(|project| !project.archived);
    let installation = state
        .project
        .as_ref()
        .map(|scope| scope.installation.clone())
        .unwrap_or_default();
    let mut children = Vec::new();
    match (state.capable, &state.read) {
        (Some(false), _) => {
            children.push(toned(k, UPGRADE_SAID, Tone::Warn).key("shared-upgrade"));
        }
        (Some(true), _) if project.is_some_and(|project| project.repository.is_none()) => {
            children.push(
                toned(k, NO_REPOSITORY_SAID, Tone::Warn)
                    .key("shared-no-repository")
                    .label(NO_REPOSITORY_SAID),
            );
            if live {
                children.push(
                    Button::new("Repository…")
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .on_press(|app: &mut App| app.choose_repository())
                        .build(k)
                        .key("shared-repository"),
                );
            }
        }
        (_, None) if let Some(why) = &state.failed => {
            children.push(toned(k, why.clone(), Tone::Bad).key("shared-failed"));
        }
        (_, None) => children.push(
            row()
                .gap(8.0)
                .center_y()
                .child(Spinner::new().size(12.0).build(k))
                .child(muted(k, "Reading the shared branches…")),
        ),
        (_, Some(read)) => {
            let target = read
                .branches
                .first()
                .map_or("the default branch".to_string(), |one| one.target.clone());
            children.push(
                row()
                    .w_full()
                    .gap(12.0)
                    .center_y()
                    .child(
                        muted(
                            k,
                            format!(
                                "A shared branch collects several Tasks before any of it reaches {target}. Each Task merges into the branch; one final merge request then lands the whole of it."
                            ),
                        )
                        .grow(1.0),
                    )
                    .children(live.then(|| new_button(k, "shared-new"))),
            );
            if let Some(why) = &state.failed {
                children.push(
                    toned(
                        k,
                        format!("Collie could not read them again: {why}. What is shown is from the last read."),
                        Tone::Bad,
                    )
                    .key("shared-stale"),
                );
            }
            if read.branches.is_empty() {
                let said = "No shared branch in this Project. Use one when several Tasks should land together: they merge into the branch, and one final merge request takes it to the default branch.";
                children.push(muted(k, said).key("shared-empty").label(said));
                if live {
                    children.push(new_button(k, "shared-empty-new"));
                }
            }
            let names: HashMap<String, String> = app
                .placed()
                .into_iter()
                .filter(|placed| placed.installation == installation)
                .map(|placed| (placed.task.id.clone(), placed.task.name.clone()))
                .collect();
            children.extend(
                read.branches
                    .iter()
                    .enumerate()
                    .map(|(at, one)| branch_section(k, at, one, &installation, &names, live)),
            );
        }
    }
    dialog(app, k, layer);
    col()
        .key("shared-page")
        .label("Shared branches")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(super::common::page(
            "shared-scroll",
            "Shared branches",
            children,
        ))
}
