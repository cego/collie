//! New Task: a goal confirmed once creates a Task and opens its Task chat to plan, at the
//! Projects root unless "Change…" names a checkout.

use super::{Dialog, PROJECTS_ROOT_OPTION};
use crate::App;
use crate::calls::CallError;
use collie_desktop_protocol::generated::{CreateTaskSuccess, TaskChatSuccess};
use rune::{El, TextEdit, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog as Modal, Kit, TextArea, TextInput};
use serde_json::json;

impl App {
    /// Opens New Task on the Machine of the Project in view, or this computer's.
    pub fn open_new_task(&mut self) {
        let (installation, project) = match self.scoped_project() {
            Some((installation, project)) => (installation.to_string(), Some(project.id.clone())),
            None => match self.local_installation().or_else(|| {
                self.machines
                    .first()
                    .map(|m| m.machine.installation.as_str())
            }) {
                Some(installation) => (installation.to_string(), None),
                None => return self.warn("No Machine of this Flock is reached yet".into()),
            },
        };
        let mut checkout = TextEdit::new("");
        checkout.focused = false;
        self.board.dialog = Some(Dialog::NewTask {
            installation,
            project,
            goal: TextEdit::new(""),
            changing: false,
            checkout,
            why: None,
            sending: false,
        });
    }

    pub fn change_new_task(&mut self) {
        if let Some(Dialog::NewTask { changing, .. }) = &mut self.board.dialog {
            *changing = !*changing;
        }
    }

    pub fn create_task(&mut self) {
        let Some(Dialog::NewTask {
            installation,
            project,
            goal,
            checkout,
            why,
            sending,
            ..
        }) = &mut self.board.dialog
        else {
            return;
        };
        let instruction = goal.text.trim().to_string();
        if instruction.is_empty() || *sending {
            return;
        }
        let Some(core) = self.core.clone() else {
            return;
        };
        *sending = true;
        *why = None;
        let installation = installation.clone();
        let workspace = workspace_of(checkout);
        let mut payload = json!({"installation": installation, "instruction": instruction});
        if let Some(project) = project {
            payload["project"] = json!(project);
        }
        core.request(
            "createTask",
            payload,
            move |app: &mut App, answer: Result<CreateTaskSuccess, CallError>| match answer {
                Ok(made) => {
                    app.board.dialog = None;
                    app.open_new_task_record(&installation, &made.task);
                    app.open_planning_chat(installation, made.task, Some(workspace));
                }
                Err(failed) => {
                    if let Some(Dialog::NewTask { why, sending, .. }) = &mut app.board.dialog {
                        *why = Some(failed.to_string());
                        *sending = false;
                    }
                }
            },
        );
    }

    fn open_new_task_record(&mut self, installation: &str, task: &str) {
        let machine = self
            .machines
            .iter()
            .find(|shown| shown.machine.installation == installation)
            .map_or_else(String::new, |shown| shown.machine.name.clone());
        self.record.trail.clear();
        self.nav.returns_to = None;
        self.open_record_in(
            installation.to_string(),
            String::new(),
            machine,
            Some(task.to_string()),
            Some("plan"),
            Default::default(),
        );
    }

    /// Asks for the Task chat in `workspace`; a host that does not take it is asked without.
    fn open_planning_chat(
        &mut self,
        installation: String,
        task: String,
        workspace: Option<String>,
    ) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let mut payload = json!({"installation": installation, "task": task});
        if let Some(workspace) = &workspace {
            payload["workspace"] = json!(workspace);
        }
        core.request(
            "taskChat",
            payload,
            move |app: &mut App, answer: Result<TaskChatSuccess, CallError>| match answer {
                Ok(TaskChatSuccess::Opened(opened)) => {
                    app.hold_task_chat(installation.clone(), task.clone(), opened.chat);
                    if app.on_task(&installation, &task) {
                        app.show_tab("plan");
                    }
                }
                Ok(TaskChatSuccess::NotOffered(_)) if workspace.is_some() => {
                    app.open_planning_chat(installation, task, None)
                }
                Ok(TaskChatSuccess::NotOffered(_)) if app.on_task(&installation, &task) => {
                    app.draw_task_chat(installation, task, None)
                }
                Ok(TaskChatSuccess::NotOffered(_)) => {}
                Err(why) => app.warn(format!("The Task chat did not open: {why}")),
            },
        );
    }
}

fn workspace_of(checkout: &TextEdit) -> String {
    match checkout.text.trim() {
        "" => PROJECTS_ROOT_OPTION.to_string(),
        named => named.to_string(),
    }
}

/// "Plans at the Projects root on vm-mk.", or in the checkout named.
pub fn summary(machine: &str, project: Option<&str>, checkout: &TextEdit) -> String {
    let at = match workspace_of(checkout).as_str() {
        PROJECTS_ROOT_OPTION => "at the Projects root".to_string(),
        named => format!("in {named}"),
    };
    let plans = format!("Plans {at} on {machine}.");
    match project {
        Some(project) => format!("In {project}. {plans}"),
        None => plans,
    }
}

fn goal_edit(app: &mut App) -> &mut TextEdit {
    match &mut app.board.dialog {
        Some(Dialog::NewTask { goal, .. }) => goal,
        _ => unreachable!("New Task is open"),
    }
}

fn checkout_edit(app: &mut App) -> &mut TextEdit {
    match &mut app.board.dialog {
        Some(Dialog::NewTask { checkout, .. }) => checkout,
        _ => unreachable!("New Task is open"),
    }
}

pub fn form(app: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some(Dialog::NewTask {
        installation,
        project,
        goal,
        changing,
        checkout,
        why,
        sending,
    }) = &app.board.dialog
    else {
        return;
    };
    let machine = app
        .machines
        .iter()
        .find(|shown| &shown.machine.installation == installation)
        .map_or(installation.as_str(), |shown| shown.machine.name.as_str());
    let project_name = project.as_ref().and_then(|id| {
        app.scoped_project()
            .filter(|(_, p)| &p.id == id)
            .map(|(_, p)| p.name.clone())
    });
    let said = summary(machine, project_name.as_deref(), checkout);
    let mut body = col()
        .gap(12.0)
        .padding(16.0)
        .pt(0.0)
        .w_full()
        .child(
            text("Opens a Task chat to shape a plan with you. Nothing runs until you hand the plan to Collie.")
                .font(k.ty.small)
                .color(k.c.text_muted)
                .wrap()
                .w_full(),
        )
        .child(
            TextArea::new(goal)
                .rows(4)
                .label("What do you want done?")
                .on_edit(goal_edit)
                .build(k)
                .key("new-task-goal"),
        )
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    text(said.clone())
                        .key("new-task-summary")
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
                        .on_press(App::change_new_task)
                        .build(k)
                        .key("new-task-change"),
                ),
        );
    if *changing {
        body = body.child(
            TextInput::new(checkout)
                .label("Checkout")
                .placeholder("A directory under the Projects root, or projects-root")
                .width(None)
                .on_edit(checkout_edit)
                .on_submit(|app: &mut App, _: &mut rune::Tx| app.create_task())
                .build(k)
                .key("new-task-checkout"),
        );
    }
    body = body.children(why.clone().map(|why| {
        text(why.clone())
            .key("new-task-why")
            .role("alert")
            .label(why)
            .font(k.ty.small)
            .color(k.c.danger.fg)
            .wrap()
            .w_full()
    }));
    body = body.child(
        row().w_full().justify_end().child(
            Button::new("Create and open its chat")
                .variant(ButtonVariant::Contrast)
                .disabled(goal.text.trim().is_empty() || *sending)
                .on_press(App::create_task)
                .build(k)
                .key("new-task-create"),
        ),
    );
    Modal::new("new-task", "New Task")
        .open(true)
        .width(560.0)
        .fit()
        .child(body)
        .on_close(|app: &mut App| app.board.dialog = None)
        .build(collie_desktop_theme::dialog(k.dark), layer);
}
