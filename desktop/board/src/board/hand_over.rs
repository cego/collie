//! Hand to Collie: a ready plan's one-line summary and one button that starts its Run, with
//! "Change…" for the Workflow, its inputs and the workspace. The Machine is the Task's own.

use super::{Dialog, PROJECTS_ROOT_OPTION, Startable, arguments_of, offer_form};
use crate::App;
use crate::calls::CallError;
use crate::record::plan::counted;
use collie_desktop_protocol::generated::{HandOver, Task, TaskStartSuccess, WorkflowsSuccessItem};
use rune::{El, TextEdit, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog as Modal, Kit, TextInput};
use serde_json::{Value, json};

const WORK_SOURCES: [&str; 2] = ["work-source", "plan-dir"];
const PREFERRED: &str = "implement";

pub struct HandOverForm {
    pub(super) card: String,
    installation: String,
    machine: String,
    task: String,
    revision: f64,
    tickets: f64,
    criteria: f64,
    workspace: TextEdit,
    workflows: Option<Result<Vec<Startable>, String>>,
    chosen: Option<String>,
    inputs: Vec<offer_form::OfferEntry>,
    changing: bool,
    why: Option<String>,
    stale: bool,
    sending: bool,
}

/// Ready: nothing missing and no Run started from it yet.
pub fn ready(task: &Task) -> bool {
    super::model::column_of(task) == super::model::Column::Planning
        && task
            .hand_over
            .as_ref()
            .is_some_and(|h| h.missing.is_empty() && h.started.is_none())
}

/// The Run a Planning Task's spec was handed over as.
pub fn handed(task: &Task) -> Option<String> {
    (super::model::column_of(task) == super::model::Column::Planning)
        .then(|| task.hand_over.as_ref()?.started.clone())
        .flatten()
        .map(|run| format!("Handed to Collie as {run}"))
}

fn open_form(app: &mut App) -> Option<&mut HandOverForm> {
    match &mut app.board.dialog {
        Some(Dialog::HandOver(form)) => Some(form),
        _ => None,
    }
}

fn entries(app: &mut App) -> &mut Vec<offer_form::OfferEntry> {
    &mut open_form(app).expect("Hand to Collie is open").inputs
}

fn workspace_edit(app: &mut App) -> &mut TextEdit {
    &mut open_form(app).expect("Hand to Collie is open").workspace
}

fn name_of(path: &str) -> &str {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or(path)
}

fn then_said(inputs: &[offer_form::OfferEntry]) -> Option<&'static str> {
    let then = inputs.iter().find(|e| e.field.name == "then")?;
    Some(match then.choice.as_deref() {
        Some("finish") => "When the merge request is open, finish there.",
        Some("release") => "When the merge request is open, release it.",
        _ => "When the merge request is open, ask me.",
    })
}

/// "Build it with implement on vm-mk, in collie, from spec revision 3: 4 tickets, 11 criteria."
fn summary(form: &HandOverForm) -> String {
    let workflow = form.chosen.as_deref().unwrap_or("a Workflow");
    let workspace = form.workspace.text.trim();
    let at = if workspace.is_empty() {
        "at the Projects root".to_string()
    } else {
        format!("in {}", name_of(workspace))
    };
    let said = format!(
        "Build it with {workflow} on {}, {at}, from spec revision {}: {}, {}.",
        form.machine,
        form.revision,
        counted(form.tickets, "ticket", "tickets"),
        counted(form.criteria, "criterion", "criteria"),
    );
    match then_said(&form.inputs) {
        Some(then) => format!("{said} {then}"),
        None => said,
    }
}

impl App {
    /// Hand to Collie, unless this Machine's host answered that it takes no `task_start`.
    pub fn hands_over(&self, installation: &str, task: &Task) -> bool {
        ready(task) && !self.board.no_task_start.contains(installation)
    }

    pub fn primary_of(&self, installation: &str, task: &Task) -> Option<super::cards::CardAction> {
        super::cards::primary_action(task).filter(|action| {
            *action != super::cards::CardAction::HandToCollie || self.hands_over(installation, task)
        })
    }

    pub fn open_hand_over(&mut self, key: &str) {
        let Some(placed) = self.placed_by(key) else {
            return;
        };
        let Some(hand_over) = placed.task.hand_over.clone() else {
            return;
        };
        let opened = HandOverForm {
            card: key.to_string(),
            installation: placed.installation.to_string(),
            machine: placed.machine.clone(),
            task: placed.task.id.clone(),
            revision: hand_over.revision,
            tickets: hand_over.tickets,
            criteria: hand_over.criteria,
            workspace: TextEdit::new(hand_over.workspace.as_deref().unwrap_or("")),
            workflows: None,
            chosen: None,
            inputs: Vec::new(),
            changing: false,
            why: None,
            stale: false,
            sending: false,
        };
        self.board.dialog = Some(Dialog::HandOver(Box::new(opened)));
        self.read_hand_over_workflows();
    }

    fn read_hand_over_workflows(&mut self) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let Some(form) = open_form(self) else {
            return;
        };
        let named = form.workspace.text.trim().to_string();
        let project = if named.is_empty() {
            PROJECTS_ROOT_OPTION.to_string()
        } else {
            named.clone()
        };
        form.workflows = None;
        let asked = form.installation.clone();
        core.request(
            "workflows",
            json!({"installation": asked, "project": project}),
            move |app: &mut App, read: Result<Vec<WorkflowsSuccessItem>, CallError>| {
                let Some(form) = open_form(app) else {
                    return;
                };
                if form.installation != asked || form.workspace.text.trim() != named {
                    return;
                }
                let read = read.map_err(|why| why.0).map(|all| {
                    all.into_iter()
                        .filter(|one| {
                            one.inputs.iter().any(|input| {
                                WORK_SOURCES.contains(&input.strategy.as_deref().unwrap_or(""))
                            })
                        })
                        .map(|one| Startable {
                            id: one.id,
                            title: one.title,
                            arguments: arguments_of(
                                one.inputs
                                    .into_iter()
                                    .filter(|input| {
                                        !WORK_SOURCES
                                            .contains(&input.strategy.as_deref().unwrap_or(""))
                                    })
                                    .collect(),
                            ),
                        })
                        .collect::<Vec<_>>()
                });
                let first = match &read {
                    Ok(found) if found.is_empty() => {
                        form.why = Some("No Workflow here builds from a plan".into());
                        None
                    }
                    Ok(found) => found
                        .iter()
                        .find(|one| one.id == PREFERRED)
                        .or(found.first())
                        .map(|one| one.id.clone()),
                    Err(_) => None,
                };
                let kept = form.chosen.clone().filter(|id| {
                    read.as_ref()
                        .is_ok_and(|found| found.iter().any(|one| one.id == *id))
                });
                form.workflows = Some(read);
                if let Some(id) = kept.or(first) {
                    app.choose_hand_over_workflow(&id);
                }
            },
        );
    }

    fn choose_hand_over_workflow(&mut self, id: &str) {
        let Some(form) = open_form(self) else {
            return;
        };
        let arguments = form
            .workflows
            .as_ref()
            .and_then(|read| read.as_ref().ok())
            .and_then(|all| all.iter().find(|one| one.id == id))
            .map(|one| one.arguments.clone());
        let mut fresh = offer_form::entries_for(arguments.as_ref());
        for entry in &mut fresh {
            entry.edit.focused = false;
        }
        form.chosen = Some(id.to_string());
        form.inputs = fresh;
    }

    fn change_hand_over(&mut self) {
        if let Some(form) = open_form(self) {
            form.changing = !form.changing;
        }
    }

    fn reload_hand_over(&mut self) {
        let Some(card) = open_form(self).map(|form| form.card.clone()) else {
            return;
        };
        let Some(hand_over): Option<HandOver> = self
            .placed_by(&card)
            .and_then(|placed| placed.task.hand_over.clone())
        else {
            return;
        };
        let Some(form) = open_form(self) else {
            return;
        };
        form.revision = hand_over.revision;
        form.tickets = hand_over.tickets;
        form.criteria = hand_over.criteria;
        form.why = None;
        form.stale = false;
    }

    fn close_hand_over(&mut self) {
        if open_form(self).is_some_and(|form| !form.sending) {
            self.board.dialog = None;
        }
    }

    fn start_hand_over(&mut self) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let Some(form) = open_form(self) else {
            return;
        };
        let Some(workflow) = form.chosen.clone() else {
            return;
        };
        if form.sending {
            return;
        }
        let arguments = form
            .workflows
            .as_ref()
            .and_then(|read| read.as_ref().ok())
            .and_then(|all| all.iter().find(|one| one.id == workflow))
            .map(|one| one.arguments.clone());
        let Some(read) = offer_form::read_form(arguments.as_ref(), &mut form.inputs) else {
            return;
        };
        let inputs: serde_json::Map<String, Value> = read
            .as_object()
            .into_iter()
            .flatten()
            .map(|(name, value)| {
                let said = value.as_str().map_or_else(|| value.to_string(), String::from);
                (name.clone(), Value::String(said))
            })
            .collect();
        let installation = form.installation.clone();
        let mut payload = json!({"installation": installation, "task": form.task,
            "revision": form.revision as i64, "workflow": workflow});
        if !inputs.is_empty() {
            payload["inputs"] = Value::Object(inputs);
        }
        let workspace = form.workspace.text.trim();
        if !workspace.is_empty() {
            payload["workspace"] = json!(workspace);
        }
        form.sending = true;
        form.why = None;
        form.stale = false;
        core.request(
            "taskStart",
            payload,
            move |app: &mut App, answer: Result<TaskStartSuccess, CallError>| match answer {
                Ok(TaskStartSuccess::Started(_)) => app.board.dialog = None,
                Ok(TaskStartSuccess::NotOffered(_)) => {
                    app.board.no_task_start.insert(installation);
                    app.board.dialog = None;
                }
                Err(refused) => {
                    if let Some(form) = open_form(app) {
                        // WARNING: `handOverReady` in src/run-actions.ts words a stale revision so.
                        form.stale = refused.0.contains("'s spec is at revision");
                        form.why = Some(refused.0);
                        form.sending = false;
                    }
                }
            },
        );
    }
}

fn workflow_picker(form: &HandOverForm, k: &Kit) -> El {
    let mut list = col()
        .key("hand-workflows")
        .role("group")
        .label("Workflow")
        .gap(2.0)
        .w_full();
    if let Some(Ok(found)) = &form.workflows {
        list = list.children(found.iter().map(|one| {
            let id = one.id.clone();
            Button::new(format!("{} · {}", one.id, one.title))
                .variant(if form.chosen.as_deref() == Some(one.id.as_str()) {
                    ButtonVariant::Contrast
                } else {
                    ButtonVariant::Ghost
                })
                .on_press(move |app: &mut App| app.choose_hand_over_workflow(&id))
                .build(k)
                .key(format!("hand-workflow-{}", one.id))
        }));
    }
    list
}

fn quiet(said: String, key: &str, k: &Kit) -> El {
    text(said.clone())
        .key(key.to_string())
        .label(said)
        .font(k.ty.small)
        .color(k.c.text_muted)
        .wrap()
        .w_full()
}

pub fn view(form: &HandOverForm, title: &str, k: &Kit, layer: &mut Vec<El>) {
    let said = summary(form);
    let mut body = col()
        .key("hand-over")
        .gap(12.0)
        .padding(16.0)
        .pt(0.0)
        .w_full()
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    text(said.clone())
                        .key("hand-summary")
                        .role("status")
                        .label(said)
                        .font(k.ty.small)
                        .color(k.c.text_base)
                        .wrap()
                        .grow(1.0)
                        .shrink(),
                )
                .child(
                    Button::new("Change…")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(App::change_hand_over)
                        .build(k)
                        .key("hand-change"),
                ),
        );
    if form.workflows.is_none() {
        body = body.child(quiet("Reading this Machine's Workflows…".into(), "hand-reading", k));
    }
    if form.changing {
        body = body
            .child(quiet(format!("On {}", form.machine), "hand-machine", k))
            .child(workflow_picker(form, k))
            .children(offer_form::controls(
                &form.inputs,
                entries,
                App::start_hand_over,
                "hand-input-",
                k,
            ))
            .child(
                TextInput::new(&form.workspace)
                    .width(None)
                    .label("Workspace")
                    .placeholder("The Projects root")
                    .on_edit(workspace_edit)
                    .on_submit(|app: &mut App, _: &mut rune::Tx| app.read_hand_over_workflows())
                    .build(k)
                    .key("hand-workspace"),
            );
    }
    let failed = match &form.workflows {
        Some(Err(why)) => Some(format!("Its Workflows could not be read: {why}")),
        _ => form.why.clone(),
    };
    body = body.children(failed.map(|why| {
        text(why.clone())
            .key("hand-why")
            .role("alert")
            .label(why)
            .font(k.ty.small)
            .color(k.c.danger.fg)
            .wrap()
            .w_full()
    }));
    let mut buttons = row().w_full().gap(8.0).center_y().child(
        text("Or say it: hand it to Collie")
            .key("hand-say")
            .font(k.ty.small)
            .color(k.c.text_muted)
            .grow(1.0)
            .shrink(),
    );
    if form.stale {
        buttons = buttons.child(
            Button::new("Reload the summary")
                .variant(ButtonVariant::Outline)
                .on_press(App::reload_hand_over)
                .build(k)
                .key("hand-reload"),
        );
    }
    body = body.child(
        buttons.child(
            Button::new("Start the Run")
                .variant(ButtonVariant::Contrast)
                .disabled(form.sending || form.stale || form.chosen.is_none())
                .on_press(App::start_hand_over)
                .build(k)
                .key("hand-start"),
        ),
    );
    Modal::new("hand-to-collie", "Hand to Collie")
        .description(format!(
            "“{title}” leaves Planning. Collie builds it, reviews it and checks it, then brings it back to you."
        ))
        .open(true)
        .width(560.0)
        .fit()
        .child(body)
        .on_close(App::close_hand_over)
        .build(collie_desktop_theme::dialog(k.dark), layer);
}
