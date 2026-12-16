use super::{Dialog, PROJECTS_ROOT_OPTION, Shown, new_request};
use crate::calls::CallError;
use crate::shell::Page;
use crate::{App, icons};
use collie_desktop_protocol::generated::{
    CheckoutsSuccessItem, CreateTaskSuccess, Project, TaskChatSuccess,
};
use rune::{El, Key, KeyEvent, Mods, TextEdit, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Dialog as Modal, Kit, Menu, MenuItem, Placement, TextArea};
use serde_json::json;

#[derive(Clone, Copy, PartialEq)]
enum Picker {
    Machine,
    Project,
    Checkout,
}

#[derive(Default)]
pub struct NewTask {
    installation: String,
    project: Option<String>,
    goal: TextEdit,
    picker: Option<Picker>,
    reading: Option<String>,
    checkouts: Option<Result<Vec<CheckoutsSuccessItem>, String>>,
    chosen: Option<String>,
    why: Option<String>,
    sending: bool,
}

fn live(machines: &[Shown]) -> impl Iterator<Item = &Shown> {
    machines.iter().filter(|m| m.as_of.is_none())
}

impl NewTask {
    fn machine<'a>(&self, machines: &'a [Shown]) -> Option<&'a Shown> {
        live(machines).find(|m| m.machine.installation == self.installation)
    }

    fn project<'a>(&self, machines: &'a [Shown]) -> Option<&'a Project> {
        let id = self.project.as_ref()?;
        self.machine(machines)?
            .projects
            .iter()
            .find(|p| !p.archived && &p.id == id)
    }

    fn workspace<'a>(&'a self, machines: &[Shown]) -> Option<&'a str> {
        self.machine(machines)?;
        let repository = match &self.project {
            Some(_) => self.project(machines)?.repository.as_ref(),
            None => None,
        };
        if let Some(chosen) = &self.chosen {
            return Some(chosen);
        }
        if let Some(repository) = repository {
            let found = self.checkouts.as_ref()?.as_ref().ok()?;
            let mut matching = found.iter().filter(|one| &one.repository == repository);
            if let (Some(one), None) = (matching.next(), matching.next()) {
                return Some(&one.path);
            }
        }
        Some(PROJECTS_ROOT_OPTION)
    }

    fn ready(&self, machines: &[Shown]) -> bool {
        !self.sending && !self.goal.text.trim().is_empty() && self.workspace(machines).is_some()
    }
}

fn draft(app: &mut App) -> Option<&mut NewTask> {
    match &mut app.board.dialog {
        Some(Dialog::NewTask(new)) => Some(new),
        _ => None,
    }
}

impl App {
    pub fn open_new_task(&mut self) {
        if draft(self).is_some() {
            return;
        }
        let visible = crate::pages::project::shown(self).filter(|(at, p)| {
            !p.archived && live(&self.machines).any(|m| m.machine.installation == *at)
        });
        let (installation, project) = match visible {
            Some((at, p)) => (at.to_string(), Some(p.id.clone())),
            None => {
                let Some(machine) = live(&self.machines).min_by_key(|m| m.machine.target.is_some())
                else {
                    return self.warn("No Machine of this Flock is reached yet".into());
                };
                (machine.machine.installation.clone(), None)
            }
        };
        self.board.dialog = Some(Dialog::NewTask(Box::new(NewTask {
            installation,
            project,
            ..NewTask::default()
        })));
        self.resolve_task_checkout();
    }

    fn open_picker(&mut self, picker: Picker) {
        if let Some(new) = draft(self).filter(|new| !new.sending) {
            new.picker = Some(picker);
            if picker == Picker::Checkout {
                self.read_task_checkouts();
            }
        }
    }

    fn pick(&mut self, picker: Picker, value: &str) {
        let Some(new) = draft(self).filter(|new| !new.sending) else {
            return;
        };
        new.picker = None;
        match picker {
            Picker::Machine => {
                if new.installation == value {
                    return;
                }
                new.installation = value.into();
                new.project = None;
                new.checkouts = None;
            }
            Picker::Project => {
                let id = (!value.is_empty()).then(|| value.to_string());
                if new.project == id {
                    return;
                }
                new.project = id;
                if !matches!(new.checkouts, Some(Ok(_))) {
                    new.checkouts = None;
                }
            }
            Picker::Checkout => {
                new.chosen = Some(value.into());
                return;
            }
        }
        new.reading = None;
        new.chosen = None;
        self.resolve_task_checkout();
    }

    fn resolve_task_checkout(&mut self) {
        if let Some(Dialog::NewTask(new)) = &self.board.dialog
            && new
                .project(&self.machines)
                .is_some_and(|p| p.repository.is_some())
        {
            self.read_task_checkouts();
        }
    }

    fn read_task_checkouts(&mut self) {
        let (Some(core), Some(Dialog::NewTask(new))) = (&self.core, &mut self.board.dialog) else {
            return;
        };
        if new.reading.is_some() || new.checkouts.is_some() {
            return;
        }
        let asked = new_request();
        new.reading = Some(asked.clone());
        core.request(
            "checkouts",
            json!({"installation": new.installation}),
            move |app: &mut App, answer: Result<Vec<CheckoutsSuccessItem>, CallError>| {
                if let Some(new) = draft(app)
                    && new.reading.as_ref() == Some(&asked)
                {
                    new.reading = None;
                    new.checkouts = Some(answer.map_err(|why| why.to_string()));
                }
            },
        );
    }

    fn retry_task_checkouts(&mut self) {
        if let Some(new) = draft(self).filter(|new| !new.sending) {
            new.checkouts = None;
            self.read_task_checkouts();
        }
    }

    fn close_new_task(&mut self) {
        if draft(self).is_some_and(|new| !new.sending) {
            self.board.dialog = None;
        }
    }

    pub fn create_task(&mut self) {
        let (Some(core), Some(Dialog::NewTask(new))) = (&self.core, &mut self.board.dialog) else {
            return;
        };
        if !new.ready(&self.machines) {
            return;
        }
        let workspace = new.workspace(&self.machines).unwrap().to_string();
        new.sending = true;
        new.why = None;
        let installation = new.installation.clone();
        let mut payload =
            json!({"installation": installation, "instruction": new.goal.text.trim()});
        if let Some(project) = &new.project {
            payload["project"] = json!(project);
        }
        core.request(
            "createTask",
            payload,
            move |app: &mut App, answer: Result<CreateTaskSuccess, CallError>| match answer {
                Ok(made) => {
                    app.board.dialog = None;
                    app.nav.page = Page::Board;
                    app.open_new_task_record(&installation, &made.task);
                    app.open_planning_chat(installation, made.task, Some(workspace));
                }
                Err(failed) => {
                    if let Some(new) = draft(app) {
                        new.why = Some(failed.to_string());
                        new.sending = false;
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

    pub(crate) fn retry_planning_chat(&mut self) {
        let Some(record) = self.record.open.as_mut() else {
            return;
        };
        let (Some(task), Some((_, workspace))) = (record.task.clone(), record.chat_refused.take())
        else {
            return;
        };
        let installation = record.installation.clone();
        self.open_planning_chat(installation, task, workspace);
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
                Err(why) => {
                    let said = format!("The Task chat did not open: {why}");
                    match app.record.open.as_mut() {
                        Some(record)
                            if record.installation == installation
                                && record.task.as_deref() == Some(task.as_str()) =>
                        {
                            record.chat_refused = Some((said, workspace));
                        }
                        _ => app.warn(said),
                    }
                }
            },
        );
    }
}

fn name_of(path: &str) -> &str {
    path.trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or(path)
}

fn goal_edit(app: &mut App) -> &mut TextEdit {
    match &mut app.board.dialog {
        Some(Dialog::NewTask(new)) => &mut new.goal,
        _ => unreachable!("New Task is open"),
    }
}

const GOAL_PROMPT: &str = "What do you want done?";

fn checkout_name(new: &NewTask, path: &str) -> String {
    if path == PROJECTS_ROOT_OPTION {
        return "Projects root".into();
    }
    let name = name_of(path);
    if let Some(Ok(all)) = &new.checkouts
        && all
            .iter()
            .any(|other| other.path != path && name_of(&other.path) == name)
    {
        return format!("{name} · {path}");
    }
    name.into()
}

fn picker(app: &App, new: &NewTask, which: Picker, k: &Kit, popup: &mut Vec<El>) -> El {
    let machine = new.machine(&app.machines);
    let workspace = new.workspace(&app.machines);
    let (key, label, value) = match which {
        Picker::Machine => (
            "new-task-machine",
            "Machine",
            machine
                .map_or("Unavailable", |m| &m.machine.name)
                .to_string(),
        ),
        Picker::Project => (
            "new-task-project",
            "Project",
            match &new.project {
                None => "Unsorted".into(),
                Some(_) => new
                    .project(&app.machines)
                    .map_or("Unavailable", |p| &p.name)
                    .to_string(),
            },
        ),
        Picker::Checkout => (
            "new-task-checkout",
            "Checkout",
            workspace.map_or_else(
                || "Choose a checkout".into(),
                |path| checkout_name(new, path),
            ),
        ),
    };
    let open = new.picker == Some(which);
    let disabled = new.sending || (machine.is_none() && which != Picker::Machine);
    let trigger = row()
        .key(key)
        .role("button")
        .label(format!("{label}: {value}"))
        .focusable(!disabled)
        .disabled(disabled)
        .press_on_return()
        .on_press(move |app: &mut App| app.open_picker(which))
        .w_full()
        .min_w(0.0)
        .center_y()
        .gap(8.0)
        .h(32.0)
        .px(10.0)
        .radius(k.radius.md)
        .border(1.0, k.c.border_base)
        .focus_ring(2.0, 1.0, k.c.border_focus)
        .fill(if open { k.c.layer_03 } else { k.c.layer_01 })
        .hover(k.c.hover)
        .child(
            text(value)
                .font(k.ty.ui)
                .color(if disabled {
                    k.c.text_faint
                } else {
                    k.c.text_base
                })
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .truncate()
                .a11y_hidden(),
        )
        .child(
            icon(&icons::CHEVRON_DOWN, 14.0)
                .color(k.c.icon_muted)
                .a11y_hidden(),
        );
    let mut menu = Menu::new(key)
        .label(label)
        .trigger(trigger)
        .open(open)
        .placement(Placement::TopStart)
        .on_close(|app: &mut App| {
            if let Some(new) = draft(app) {
                new.picker = None;
            }
        });
    if open {
        let item = move |name: String, value: &str, checked: bool| {
            let value = value.to_string();
            MenuItem::new(name)
                .key(format!("{key}:{value}"))
                .checked(checked)
                .on_select(move |app: &mut App| app.pick(which, &value))
        };
        match which {
            Picker::Machine => {
                for m in live(&app.machines) {
                    let m = &m.machine;
                    menu = menu.item(item(
                        m.name.clone(),
                        &m.installation,
                        m.installation == new.installation,
                    ));
                }
            }
            Picker::Project => {
                menu = menu.item(item("Unsorted".into(), "", new.project.is_none()));
                if let Some(m) = machine {
                    for p in m.projects.iter().filter(|p| !p.archived) {
                        menu = menu.item(item(
                            p.name.clone(),
                            &p.id,
                            new.project.as_ref() == Some(&p.id),
                        ));
                    }
                }
            }
            Picker::Checkout => {
                menu = menu.item(item(
                    "Projects root".into(),
                    PROJECTS_ROOT_OPTION,
                    workspace == Some(PROJECTS_ROOT_OPTION),
                ));
                if new.reading.is_some() {
                    menu = menu.group_label("Reading checkouts…");
                }
                if let Some(Ok(all)) = &new.checkouts {
                    for one in all {
                        menu = menu.item(
                            item(
                                name_of(&one.path).into(),
                                &one.path,
                                workspace == Some(&one.path),
                            )
                            .description(one.path.clone()),
                        );
                    }
                }
            }
        }
    }
    row()
        .w_full()
        .center_y()
        .child(
            text(label)
                .key(format!("{key}-label"))
                .w(88.0)
                .font(k.ty.small_medium)
                .color(k.c.text_base),
        )
        .child(menu.build(k, popup).grow(1.0).shrink().min_w(0.0))
}

fn task_key(app: &mut App, event: &KeyEvent, tx: &mut Tx) -> bool {
    if event.key != Key::Enter {
        return false;
    }
    let mods = event.mods;
    let primary = if cfg!(target_os = "macos") {
        mods.cmd && !mods.ctrl
    } else {
        mods.ctrl || mods.cmd
    };
    if primary && !mods.alt && !mods.shift {
        if !tx.key_repeat() {
            app.create_task();
        }
        return true;
    }
    if mods == Mods::default() && tx.focus_within("new-task-goal") {
        if draft(app).is_some_and(|new| !new.sending) {
            goal_edit(app).insert("\n");
        }
        return true;
    }
    false
}

pub fn form(app: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some(Dialog::NewTask(new)) = &app.board.dialog else {
        return;
    };
    let NewTask {
        goal, why, sending, ..
    } = new.as_ref();
    let mut popup = Vec::new();
    let mut body = col()
        .gap(12.0)
        .padding(16.0)
        .pt(0.0)
        .w_full()
        .on_key_preview(task_key)
        .child(
            col()
                .gap(6.0)
                .w_full()
                .child(
                    text(GOAL_PROMPT)
                        .key("new-task-goal-prompt")
                        .font(k.ty.small_medium)
                        .color(k.c.text_base),
                )
                .child(
                    TextArea::new(goal)
                        .width(None)
                        .rows(7)
                        .max_height(144.0)
                        .scroll_bar(true)
                        .wrap_anywhere()
                        .read_only(*sending)
                        .label(GOAL_PROMPT)
                        .placeholder("Describe the work or paste an issue link.")
                        .on_edit(goal_edit)
                        .build(k)
                        .key("new-task-goal"),
                ),
        )
        .child(
            col().w_full().gap(8.0).children(
                [Picker::Machine, Picker::Project, Picker::Checkout]
                    .map(|which| picker(app, new, which, k, &mut popup)),
            ),
        );
    let unavailable = if new.machine(&app.machines).is_none() {
        Some("Machine unavailable. Choose another Machine.")
    } else if new.project.is_some() && new.project(&app.machines).is_none() {
        Some("Project unavailable. Choose another Project or Unsorted.")
    } else {
        None
    };
    if let Some(message) = unavailable {
        body = body.child(
            text(message)
                .key("new-task-unavailable")
                .label(message)
                .role("alert")
                .font(k.ty.small)
                .color(k.c.danger.fg),
        );
    } else if new.reading.is_some() {
        body = body.child(
            text("Reading checkouts…")
                .key("new-task-checkouts-reading")
                .role("status")
                .font(k.ty.small)
                .color(k.c.text_muted),
        );
    } else if let Some(Err(error)) = &new.checkouts {
        let said = format!("Couldn’t read checkouts. {error}");
        body = body.child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    text(said.clone())
                        .key("new-task-checkouts-why")
                        .role("alert")
                        .label(said)
                        .font(k.ty.small)
                        .color(k.c.danger.fg)
                        .max_lines(2)
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0),
                )
                .child(
                    Button::new("Retry")
                        .variant(ButtonVariant::Outline)
                        .disabled(*sending)
                        .on_press(App::retry_task_checkouts)
                        .build(k)
                        .key("new-task-retry")
                        .press_on_return(),
                ),
        );
    }
    body = body.children(why.clone().map(|why| {
        text(why.clone())
            .key("new-task-why")
            .role("alert")
            .label(why)
            .font(k.ty.small)
            .color(k.c.danger.fg)
            .max_lines(3)
            .w_full()
    }));
    body = body
        .child(
            text("Opens its Task chat to plan the work.")
                .font(k.ty.small)
                .color(k.c.text_muted),
        )
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    Button::new(if *sending {
                        "Creating…"
                    } else {
                        "Create Task"
                    })
                    .variant(ButtonVariant::Contrast)
                    .disabled(!new.ready(&app.machines))
                    .on_press(App::create_task)
                    .build(k)
                    .key("new-task-create")
                    .press_on_return(),
                )
                .child(
                    text(if cfg!(target_os = "macos") {
                        "⌘↵"
                    } else {
                        "Ctrl+Enter"
                    })
                    .font(k.ty.small)
                    .color(k.c.text_muted),
                )
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .disabled(*sending)
                        .on_press(App::close_new_task)
                        .build(k)
                        .key("new-task-cancel")
                        .press_on_return(),
                ),
        );
    Modal::new("new-task", "New Task")
        .open(true)
        .width(560.0)
        .close_button(false)
        .close_disabled(*sending)
        .fit()
        .child(body)
        .on_close(App::close_new_task)
        .build(collie_desktop_theme::dialog(k.dark), layer);
    if let Some(menu) = popup.pop() {
        layer.extend(popup);
        layer.push(menu.w(440.0).max_h(192.0));
    }
}
