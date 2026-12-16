//! A Project's Project Manager tab: its state strip, its terminal, and the Handover, News &
//! wakes and Agent side tabs read from the host's `manager` call.

use super::clock::{ago, epoch_ms};
use super::common::{Tone, heading, muted, panel, toned};
use super::settings::agents::{self, AgentSettings, harness_name};
use crate::App;
use crate::board::model::Scope;
use crate::calls::CallError;
use crate::calls::Failure;
use crate::record::view::{Framed, pane_frame, segment, segments};
use crate::shell::Page;
use crate::shell::panes::{Held, Side};
use crate::status::{Status, glyph};
use collie_desktop_chat::AgentPicker;
use collie_desktop_protocol::generated::{
    CheckIn, Machine, ManagerRotation, ManagerState, ManagerSuccess, ManagerWokenBy,
    ProjectManager, Routine, Significance, Subscription, TerminalPayload, Wake,
};
use rune::{El, TextEdit, col, row, text};
use rune_kit::{
    Button, ButtonVariant, ComboboxState, ControlSize, Kit, Placement, Spinner, TextInput,
};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// How long after a turn ends its prompt cache stays warm.
const WARM_MS: f64 = 5.0 * 60_000.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tab {
    #[default]
    Handover,
    News,
    Agent,
}

#[derive(Clone, Copy, PartialEq)]
enum Pick {
    Harness,
    Model,
    Effort,
}

#[derive(Default)]
pub struct Manager {
    pub project: Option<Scope>,
    reads: u64,
    pub read: Option<Result<ManagerSuccess, String>>,
    pub handover: Option<Result<String, String>>,
    pub tab: Tab,
    pub fallbacks: TextEdit,
    seed: String,
    pub(crate) saving: HashMap<String, Scope>,
    picker: Option<Pick>,
    model_menu: ComboboxState,
    pub menu: bool,
    pub ask: TextEdit,
    asked: Option<(String, u64)>,
    pub asking: bool,
    edits: u64,
    /// A read of `project` is on its way, so opening its tab waits for it rather than asking again.
    reading: bool,
    /// Projects whose host refused the `manager` call: they draw no Project Manager tab.
    pub refused: HashSet<Scope>,
}

impl Manager {
    fn choice_ready(&self) -> bool {
        !self.reading && matches!(self.read, Some(Ok(_)))
    }

    fn saving(&self) -> bool {
        self.saving
            .values()
            .any(|scope| Some(scope) == self.project.as_ref())
    }

    pub fn opened(app: &mut App) {
        let state = &mut app.pages.manager;
        let rereads = !(state.reading && state.project == app.nav.scope);
        state.follow(app.nav.scope.clone());
        if rereads {
            state.read = None;
            state.handover = None;
        }
        state.menu = false;
        if state.project.is_none() {
            return;
        }
        app.manager_act(json!({ "_tag": "ManagerOpen" }));
        app.attach_manager();
        if rereads {
            Manager::read(app);
        }
    }

    fn follow(&mut self, project: Option<Scope>) {
        if self.project != project {
            self.fallbacks = TextEdit::default();
            self.seed.clear();
            self.read = None;
            self.handover = None;
            self.picker = None;
            self.model_menu.close();
        }
        self.project = project;
    }

    /// Reads the shown Manager's detail and handover again, keeping what is drawn until they come.
    pub(crate) fn read(app: &mut App) {
        let state = &mut app.pages.manager;
        state.reads += 1;
        let (reads, Some(project)) = (state.reads, state.project.clone()) else {
            return;
        };
        state.reading = true;
        let Some(core) = &app.core else { return };
        let payload = json!({ "installation": project.installation, "project": project.id });
        let asked = project.clone();
        core.request_refusable(
            "manager",
            payload.clone(),
            move |app: &mut App, read: Result<ManagerSuccess, Failure>| {
                if app.pages.manager.reads != reads {
                    return;
                }
                app.pages.manager.reading = false;
                match read {
                    Err(failed) if failed.refused => {
                        app.pages.manager.refused.insert(asked);
                        if app.nav.page == Page::Manager {
                            app.open_page(Page::Board);
                        }
                    }
                    Err(failed) => app.pages.manager.read = Some(Err(failed.said)),
                    Ok(read) => {
                        app.pages.manager.seeded(&read);
                        app.pages.manager.read = Some(Ok(read));
                    }
                }
            },
        );
        core.request(
            "projectHandover",
            payload,
            move |app: &mut App, read: Result<String, CallError>| {
                if app.pages.manager.reads == reads {
                    app.pages.manager.handover = Some(read.map_err(|why| why.0));
                }
            },
        );
    }
}

impl Manager {
    fn choice(&self, face: &ProjectManager) -> AgentSettings {
        let first = self
            .read
            .as_ref()
            .and_then(|r| r.as_ref().ok())
            .and_then(|r| r.agent.first());
        let (harness, model, effort) = match first {
            Some(entry) => (
                &entry.harness,
                &entry.model,
                entry.effort.as_deref().unwrap_or_default(),
            ),
            None => (&face.harness, &face.model, face.effort.as_str()),
        };
        AgentSettings {
            harness: harness.clone(),
            model: if model == agents::DEFAULT_MODEL {
                String::new()
            } else {
                model.clone()
            },
            effort: effort.into(),
        }
    }

    fn seeded(&mut self, read: &ManagerSuccess) {
        let seed = read
            .agent
            .iter()
            .skip(1)
            .map(|entry| format!("{}/{}", entry.harness, entry.model))
            .collect::<Vec<_>>()
            .join(", ");
        if self.fallbacks.text == self.seed {
            self.fallbacks.replace_text(&seed);
        }
        self.seed = seed;
    }

    fn changed_fallbacks(&self) -> Option<Vec<String>> {
        let listed = |said: &str| -> Vec<String> {
            said.split(',')
                .map(|one| one.trim().to_string())
                .filter(|one| !one.is_empty())
                .collect()
        };
        let fallbacks = listed(&self.fallbacks.text);
        (fallbacks != listed(&self.seed)).then_some(fallbacks)
    }
}

impl App {
    /// The served face of the Project whose Manager tab is shown, while its host serves one.
    pub fn manager_face(&self, scope: &Scope) -> Option<&ProjectManager> {
        if self.pages.manager.refused.contains(scope) {
            return None;
        }
        self.project_of(scope)?.1.manager.as_ref()
    }

    pub(crate) fn scoped_manager(&self) -> Option<&ProjectManager> {
        self.manager_face(self.nav.scope.as_ref()?)
    }

    /// After the board changed: a changed face is read again, its terminal attached if new or
    /// rotated; a face gone leaves the tab for the Project's board.
    pub(crate) fn manager_heard(&mut self, was: Option<ProjectManager>) {
        let now = self.scoped_manager();
        if now == was.as_ref() {
            return;
        }
        let (Some(now), Some(was)) = (now, was) else {
            if now.is_none() && self.nav.page == Page::Manager {
                self.open_page(Page::Board);
            }
            self.manager_came_or_went();
            return;
        };
        if self.nav.page != Page::Manager {
            if now.woke != was.woke
                || now.overridden != was.overridden
                || now.agent_override != was.agent_override
                || now.rotated != was.rotated
            {
                self.read_rail();
            }
            return;
        }
        let renamed =
            self.manager.as_ref().and_then(|held| held.agent.as_deref()) != Some(&now.terminal);
        if renamed || was.rotated != now.rotated {
            self.attach_manager();
        }
        Manager::read(self);
    }

    fn manager_host(&self) -> Option<&Machine> {
        let project = self.pages.manager.project.as_ref()?;
        self.machines
            .iter()
            .map(|m| &m.machine)
            .find(|m| m.installation == project.installation)
    }

    fn read_manager_catalogues(&mut self) {
        let Some(machine) = self.manager_host() else {
            return;
        };
        let settings = &self.pages.settings;
        if !settings.reading_catalogues
            && !settings.catalogues.iter().any(|r| {
                r.profile == machine.profile && (r.problem.is_none() || !r.catalogues.is_empty())
            })
        {
            super::settings::refresh_catalogues(self);
        }
    }

    fn pick_manager(&mut self, field: Pick, value: String) {
        let manager = &self.pages.manager;
        if !manager.choice_ready() || manager.saving() {
            return;
        }
        let Some(face) = manager
            .project
            .as_ref()
            .and_then(|scope| self.manager_face(scope))
        else {
            return;
        };
        let mut current = manager.choice(face);
        let change = match field {
            Pick::Harness if value != current.harness => json!({ "agent": value, "effort": null }),
            Pick::Effort if value != current.effort => {
                json!({ "effort": (!value.is_empty()).then_some(value) })
            }
            Pick::Model if value != current.model => {
                let Some(machine) = self.manager_host() else {
                    return;
                };
                let agent = if value.is_empty() {
                    current.harness.clone()
                } else {
                    format!("{}/{value}", current.harness)
                };
                let mut change = json!({ "agent": agent });
                current.model = value;
                let choices = agents::agent_selects(
                    &self.pages.settings.catalogues,
                    std::slice::from_ref(&machine.profile),
                    &current,
                    0.0,
                    0,
                );
                if !choices
                    .effort
                    .options
                    .iter()
                    .any(|option| option.value == current.effort)
                {
                    change["effort"] = Value::Null;
                }
                change
            }
            _ => return,
        };
        self.manager_set(change);
    }

    /// The installation and Machine name of the shown Manager's Project.
    pub(crate) fn manager_machine(&self) -> Option<(String, String)> {
        let project = self.pages.manager.project.as_ref()?;
        let machine = self
            .manager_host()
            .map_or_else(|| project.installation.clone(), |m| m.name.clone());
        Some((project.installation.clone(), machine))
    }

    /// The board's chat follows its Project's Manager: the Flock's while one is served.
    pub fn manager_came_or_went(&mut self) {
        if self
            .chat
            .scope
            .as_ref()
            .is_none_or(|scope| scope.kind.is_none())
        {
            self.chat_to_board();
        }
        self.read_rail();
    }

    pub(crate) fn read_rail(&mut self) {
        let Some(scope) = self.nav.scope.clone() else {
            return;
        };
        if self.manager_face(&scope).is_none() {
            return;
        }
        self.pages.manager.follow(Some(scope));
        Manager::read(self);
    }

    /// Sends the rail's draft to the scoped Project's Manager; the draft stays until it is taken.
    pub fn ask_manager(&mut self) {
        let words = self.pages.manager.ask.text.trim().to_string();
        let Some(scope) = self.nav.scope.clone() else {
            return;
        };
        if words.is_empty()
            || self.pages.manager.asking
            || self.manager_face(&scope).is_none_or(|face| face.paused)
        {
            return;
        }
        let asked = self.tell_manager(&scope, words);
        self.pages.manager.asked = Some((asked, self.pages.manager.edits));
        self.pages.manager.asking = true;
    }

    /// The host's answer to a tell: the rail's own ask, once taken, clears its draft unless it
    /// was edited since.
    pub(crate) fn manager_told(&mut self, request: &str, action: &Value, taken: bool) {
        let rail = &mut self.pages.manager;
        let Some((_, sent)) = rail.asked.as_ref().filter(|(asked, _)| asked == request) else {
            return;
        };
        let unedited = *sent == rail.edits;
        rail.asking = false;
        if taken && unedited && action["words"] == rail.ask.text.trim() {
            rail.ask = TextEdit::default();
        }
    }

    pub(crate) fn manager_retold(&mut self, request: &str) {
        let rail = &mut self.pages.manager;
        if rail
            .asked
            .as_ref()
            .is_some_and(|(asked, _)| asked == request)
        {
            rail.asking = true;
        }
    }

    /// Forgets the rail's ask, so an answer to it no longer touches the draft.
    pub(crate) fn forget_ask(&mut self) {
        let rail = &mut self.pages.manager;
        rail.ask = TextEdit::default();
        rail.asked = None;
        rail.asking = false;
    }

    pub(crate) fn tell_manager(&mut self, scope: &Scope, words: String) -> String {
        let action = json!({ "_tag": "ManagerTell", "project": scope.id, "words": words });
        self.act(&scope.installation, action, None)
    }

    /// References still waiting for the Manager's pane to draw are told to it instead.
    pub(crate) fn settle_manager_send(&mut self) {
        let Some(terminal) = self.manager.as_ref().and_then(|held| held.agent.clone()) else {
            return;
        };
        let Some(scope) = self.pages.manager.project.clone() else {
            return;
        };
        let untold = self
            .sending
            .take_if(|s| s.terminal == terminal && s.installation == scope.installation);
        if let Some(untold) = untold {
            self.tell_manager(&scope, untold.text.trim_end().to_string());
        }
    }

    /// The selected cards' references for their Projects' Managers: pasted with no Enter into
    /// the Manager's pane when they are all one Project's, told to each Manager otherwise.
    pub fn send_to_manager(&mut self) {
        let by = self.picked_for_managers();
        self.clear_filing();
        if let [(scope, references)] = by.as_slice() {
            self.paste_to_manager(&scope.clone(), format!("{} ", references.join(" ")));
            return;
        }
        for (scope, references) in by {
            self.tell_manager(&scope, references.join(" "));
        }
    }

    /// Opens the Project's Manager tab and pastes `text` once its pane draws; told to it where
    /// no pane can be drawn.
    pub(crate) fn paste_to_manager(&mut self, scope: &Scope, text: String) {
        let Some(terminal) = self.manager_face(scope).map(|face| face.terminal.clone()) else {
            return;
        };
        if self.go_to.is_none() {
            self.tell_manager(scope, text.trim_end().to_string());
            return;
        }
        if self.nav.scope.as_ref() != Some(scope) {
            self.enter_scope(Some(scope.clone()));
        }
        self.open_page(Page::Manager);
        if self
            .manager
            .as_ref()
            .is_none_or(|held| held.agent.as_ref() != Some(&terminal))
        {
            self.tell_manager(scope, text.trim_end().to_string());
            return;
        }
        self.sending = Some(crate::shell::send::Sending {
            installation: scope.installation.clone(),
            terminal,
            text,
        });
    }

    pub fn selection_has_manager(&self) -> bool {
        !self.picked_for_managers().is_empty()
    }

    /// The selected cards' references, by the Project whose Manager takes them, on the
    /// Project's own Machine.
    fn picked_for_managers(&self) -> Vec<(Scope, Vec<String>)> {
        let picked: HashSet<&str> = self.board.filing.iter().map(String::as_str).collect();
        let mut by: Vec<(Scope, Vec<String>)> = Vec::new();
        if picked.is_empty() {
            return by;
        }
        for placed in self.placed() {
            if !picked.contains(placed.key.as_str()) {
                continue;
            }
            let Some(Some(project)) = &placed.task.project_id else {
                continue;
            };
            let scope = Scope {
                installation: project.installation.clone(),
                id: project.id.clone(),
            };
            if self.manager_face(&scope).is_none() {
                continue;
            }
            let reference = format!("{}:{}", placed.machine, placed.task.id);
            match by.iter_mut().find(|(seen, _)| *seen == scope) {
                Some((_, references)) => references.push(reference),
                None => by.push((scope, vec![reference])),
            }
        }
        by
    }

    fn manager_act(&mut self, mut action: Value) {
        let Some(project) = self.pages.manager.project.clone() else {
            return;
        };
        action["project"] = json!(project.id);
        self.act(&project.installation, action, None);
    }

    fn manager_set(&mut self, set: Value) {
        let mut action = json!({ "_tag": "ManagerSet" });
        for (key, value) in set.as_object().into_iter().flatten() {
            action[key] = value.clone();
        }
        self.manager_act(action);
    }

    /// Attaches the Manager's terminal on its Project's Machine, giving back any held before.
    pub(crate) fn attach_manager(&mut self) {
        let Some(project) = self.pages.manager.project.clone() else {
            return;
        };
        let Some(terminal) = self
            .manager_face(&project)
            .map(|face| face.terminal.clone())
        else {
            return;
        };
        let Some((_, machine)) = self.manager_machine() else {
            return;
        };
        let Some(go_to) = &self.go_to else { return };
        let (cols, rows) = self.manager.as_ref().map_or((100, 30), |held| {
            let (cols, rows) = held.size();
            (cols.into(), rows.into())
        });
        let opened = self.opened + 1;
        let tab = go_to(
            TerminalPayload {
                installation: project.installation,
                pane: opened.to_string(),
                run_id: None,
                agent: None,
                terminal: Some(terminal.clone()),
                cols,
                rows,
            },
            machine,
            opened,
        );
        self.give_back_manager();
        self.opened = opened;
        self.manager = Some(Held {
            id: opened,
            agent: Some(terminal),
            run: None,
            said: None,
            tab,
        });
    }

    pub(crate) fn give_back_manager(&mut self) {
        self.settle_manager_send();
        if let Some(held) = self.manager.take() {
            held.tab.leave();
        }
    }
}

fn rotation_said(cause: &ManagerRotation) -> &'static str {
    match cause {
        ManagerRotation::Started => "started",
        ManagerRotation::Size => "its context grew too large",
        ManagerRotation::Fallback => "it fell back",
        ManagerRotation::UsageReturned => "usage came back",
        ManagerRotation::Setting => "its agent changed",
        ManagerRotation::Asked => "asked",
    }
}

fn state_said(state: &ManagerState) -> &'static str {
    match state {
        ManagerState::Asleep => "Asleep",
        ManagerState::Woken => "Woken",
        ManagerState::Working => "Working",
        ManagerState::Waiting => "Waiting on you",
    }
}

fn woken_by(by: &ManagerWokenBy) -> &'static str {
    match by {
        ManagerWokenBy::News => "News",
        ManagerWokenBy::Turn => "what waited for its turn to end",
        ManagerWokenBy::Tell => "a message",
        ManagerWokenBy::CheckIn => "its check-in",
        ManagerWokenBy::Resume => "its resume",
        ManagerWokenBy::Rotate => "its rotation",
    }
}

/// A wake's cause; a turn wake that carried no News was the rotation held through the turn.
fn wake_said(wake: &Wake) -> String {
    match &wake.rotation {
        Some(rotation) if wake.by == ManagerWokenBy::Turn && wake.items.is_empty() => {
            format!("its rotation ({})", rotation_said(rotation))
        }
        _ => woken_by(&wake.by).into(),
    }
}

/// A wake's cause with any rotation it carried beside it.
fn wake_line(wake: &Wake) -> String {
    let cause = wake_said(wake);
    match &wake.rotation {
        Some(rotation) if !cause.starts_with("its rotation") => {
            format!("{cause}, rotated ({})", rotation_said(rotation))
        }
        _ => cause,
    }
}

/// What woke it: for a News wake, the newest urgent item it carried (else the newest) and its
/// Task; any other wake is its own cause.
fn woken_by_said(
    app: &App,
    by: &ManagerWokenBy,
    at: &str,
    read: Option<&ManagerSuccess>,
) -> String {
    if !matches!(by, ManagerWokenBy::News | ManagerWokenBy::Turn) {
        return woken_by(by).into();
    }
    let carried = read.and_then(|read| {
        read.wakes
            .iter()
            .find(|wake| wake.at == at && wake.by == *by)
    });
    let trigger = carried.and_then(|wake| {
        let first = wake
            .items
            .iter()
            .rev()
            .find(|item| {
                matches!(
                    item.significance,
                    Significance::Decision | Significance::Consequential
                )
            })
            .or(wake.items.last())?;
        Some((first, wake))
    });
    let Some((first, wake)) = trigger else {
        return carried.map_or_else(|| woken_by(by).into(), wake_said);
    };
    let mut said = first.text.clone();
    let task = app
        .machines
        .iter()
        .flat_map(|shown| &shown.cards)
        .find(|card| card.runs.contains(&first.run));
    if let Some(task) = task {
        said.push_str(&format!(" on {}", task.name));
    }
    let more = wake.items.len() - 1;
    if more > 0 {
        said.push_str(&format!(" and {more} more"));
    }
    said
}

fn woke_said(app: &App, face: &ProjectManager, now: f64, read: Option<&ManagerSuccess>) -> String {
    let woke = face.woke.as_ref().map(|woke| {
        format!(
            "{} by {}",
            ago(&woke.at, now),
            woken_by_said(app, &woke.by, &woke.at, read)
        )
    });
    let asleep = if face.paused {
        "Paused"
    } else {
        "Wakes on urgent News"
    };
    match (&face.state, woke) {
        (ManagerState::Asleep, Some(woke)) => format!("{asleep} · last woken {woke}"),
        (ManagerState::Asleep, None) => format!("{asleep} · not woken yet"),
        (_, Some(woke)) => format!("Woken {woke}"),
        (_, None) => "Woken".into(),
    }
}

fn subscription_of(face: &ProjectManager) -> Option<(Subscription, &'static str)> {
    let provider = face.model.split('/').next().unwrap_or_default();
    match (face.harness.as_str(), provider) {
        ("antigravity", _) => Some((Subscription::Antigravity, "Antigravity")),
        ("claude", _) | ("pi" | "opencode", "anthropic") => Some((Subscription::Claude, "Claude")),
        ("codex", _) | ("pi" | "opencode", "openai-codex") => {
            Some((Subscription::Chatgpt, "ChatGPT"))
        }
        _ => None,
    }
}

/// The running agent's subscription window, as its Project's Machine last read it.
fn window_said(app: &App, face: &ProjectManager, now: f64) -> Option<String> {
    let (subscription, name) = subscription_of(face)?;
    let machine = app.manager_host()?;
    let reading = app
        .pages
        .usage
        .machines
        .iter()
        .filter(|reading| reading.profile == machine.profile)
        .flat_map(|machine| &machine.readings)
        .filter(|reading| reading.subscription == subscription && !reading.windows.is_empty())
        .max_by(|a, b| a.at.cmp(&b.at));
    let Some(reading) = reading else {
        return Some(format!(
            "No {name} subscription window read on {} yet",
            machine.name
        ));
    };
    let windows: Vec<String> = reading
        .windows
        .iter()
        .map(|window| super::usage::current(window, now))
        .map(|window| {
            if window.reached {
                format!("{} reached", window.label)
            } else {
                format!("{} {:.0}% used", window.label, window.used_percent)
            }
        })
        .collect();
    Some(format!("{name} subscription: {}", windows.join(" · ")))
}

fn policy_said(face: &ProjectManager, routine: Option<&Routine>) -> &'static str {
    if face.paused {
        return "Paused: it takes no wakes, and its News goes to the Flock chat until you resume.";
    }
    match routine {
        Some(Routine::Next) => {
            "Urgent News wakes it when it is idle, or once its current turn ends. Routine News waits for the next wake, even while its cache is warm."
        }
        _ => {
            "Urgent News wakes it when it is idle, or once its current turn ends. Routine News wakes it only within 5 minutes of its last turn ending and outside quiet hours; otherwise it waits for the next wake."
        }
    }
}

fn cache_said(face: &ProjectManager, now: f64) -> String {
    let left = face
        .last_turn_ended
        .as_deref()
        .and_then(epoch_ms)
        .map(|ended| ended + WARM_MS - now)
        .filter(|left| *left > 0.0);
    match left {
        Some(left) => format!("Cache: warm, cools in {} min", (left / 60_000.0).ceil()),
        None => "Cache: cold".into(),
    }
}

fn tokens(n: f64) -> String {
    if n >= 1000.0 {
        format!("{}k", (n / 1000.0).round())
    } else {
        format!("{n}")
    }
}

fn button(k: &Kit, key: &str, said: &str, on: impl Fn(&mut App) + 'static) -> El {
    Button::new(said.to_string())
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .on_press(on)
        .build(k)
        .key(key.to_string())
}

fn stat(k: &Kit, key: &str, said: String) -> El {
    text(said.clone())
        .key(key.to_string())
        .label(said)
        .font(k.ty.text_small)
        .color(k.c.text_muted)
}

fn strip(app: &App, k: &Kit, face: &ProjectManager) -> El {
    let now = app.board.now();
    let usage = match &app.pages.manager.read {
        Some(Ok(read)) => Some(&read.usage),
        _ => None,
    };
    let word = state_said(&face.state);
    let paused = face.paused;
    row()
        .key("manager-strip")
        .w_full()
        .flex_wrap()
        .gap(16.0)
        .center_y()
        .child(
            col()
                .gap(2.0)
                .child(
                    text(word)
                        .key("manager-state")
                        .role("status")
                        .label(format!("Project Manager: {word}"))
                        .font(k.ty.body_medium)
                        .color(k.c.text_strong),
                )
                .child(stat(
                    k,
                    "manager-woke",
                    woke_said(
                        app,
                        face,
                        now,
                        app.pages
                            .manager
                            .read
                            .as_ref()
                            .and_then(|read| read.as_ref().ok()),
                    ),
                )),
        )
        .child(stat(
            k,
            "manager-turns",
            format!(
                "Turns today: {}",
                usage.map_or_else(|| "…".into(), |usage| usage.turns.to_string())
            ),
        ))
        .child(stat(k, "manager-cache", cache_said(face, now)))
        .child(stat(
            k,
            "manager-context",
            format!(
                "Context: {}",
                usage
                    .and_then(|usage| usage.context)
                    .map_or_else(|| "unknown".into(), |n| format!("{} tokens", tokens(n)))
            ),
        ))
        .child(rune::spacer())
        .child(
            row()
                .gap(16.0)
                .child(button(k, "manager-wake", "Wake now", |app| {
                    app.manager_act(json!({ "_tag": "ManagerTell" }))
                }))
                .child(button(
                    k,
                    "manager-pause",
                    if paused { "Resume" } else { "Pause" },
                    move |app| app.manager_set(json!({ "paused": !paused })),
                )),
        )
}

fn tabs(app: &App, k: &Kit) -> El {
    let on = app.pages.manager.tab;
    let tab = |key: &str, said: &str, tab: Tab| {
        segment(said.to_string(), on == tab, k)
            .key(format!("manager-tab-{key}"))
            .role("tab")
            .label(said.to_string())
            .on_press(move |app: &mut App| app.pages.manager.tab = tab)
    };
    segments(k)
        .role("tablist")
        .label("Project Manager")
        .focus_group()
        .child(tab("handover", "Handover", Tab::Handover))
        .child(tab("news", "News & wakes", Tab::News))
        .child(tab("agent", "Agent", Tab::Agent))
}

fn reading(k: &Kit, said: &str) -> El {
    row()
        .gap(8.0)
        .center_y()
        .child(Spinner::new().size(12.0).build(k))
        .child(muted(k, said.to_string()))
}

fn handover(app: &App, k: &Kit) -> El {
    let body = match &app.pages.manager.handover {
        None => reading(k, "Reading the handover…"),
        Some(Err(why)) => toned(k, why.clone(), Tone::Bad),
        Some(Ok(said)) => super::common::code(k, said.clone()),
    };
    panel(k, "manager-handover", "Handover")
        .child(heading(k, "What it owes and waits on"))
        .child(body)
}

fn chosen(
    k: &Kit,
    key: &str,
    choices: &[(&str, &str)],
    on: Option<&str>,
    set: fn(&str) -> Value,
) -> El {
    segments(k).children(choices.iter().map(|(value, said)| {
        let value = value.to_string();
        segment(said.to_string(), on == Some(value.as_str()), k)
            .key(format!("{key}-{value}"))
            .role("radio")
            .label(said.to_string())
            .on_press(move |app: &mut App| app.manager_set(set(&value)))
    }))
}

fn news(read: &ManagerSuccess, face: &ProjectManager, k: &Kit, now: f64) -> El {
    let item = |text_: &str| muted(k, format!("· {text_}"));
    let wakes = read.wakes.iter().rev().map(|wake| {
        let mut said = format!("{} by {}", ago(&wake.at, now), wake_line(wake));
        if wake.omitted > 0 {
            said.push_str(&format!(", {} more not carried", wake.omitted));
        }
        col()
            .gap(2.0)
            .child(text(said).font(k.ty.text_small_medium).color(k.c.text_base))
            .children(wake.items.iter().map(|one| item(&one.text)))
            .children(wake.words.as_deref().map(item))
    });
    let held: Vec<El> = read.held.iter().map(|one| item(&one.text)).collect();
    let policy = &read.policy;
    let routine = policy.routine.as_ref().map(|r| match r {
        Routine::Warm => "warm",
        Routine::Next => "next",
    });
    let check_in = policy.check_in.as_ref().map(|c| match c {
        CheckIn::Off => "off",
        CheckIn::Every30m => "30m",
        CheckIn::Every2h => "2h",
    });
    let quiet = match &policy.quiet {
        Some(quiet) => format!("Quiet hours: {} to {}", quiet.from, quiet.to),
        None => "No quiet hours".into(),
    };
    panel(k, "manager-news", "News & wakes")
        .child(heading(k, "Recent wakes"))
        .children(wakes)
        .children(read.wakes.is_empty().then(|| muted(k, "Not woken yet.")))
        .child(heading(k, "Held for the next wake"))
        .children(held.is_empty().then(|| muted(k, "Nothing held.")))
        .children(held)
        .child(heading(k, "Wake policy"))
        .child(muted(k, policy_said(face, policy.routine.as_ref())))
        .child(chosen(
            k,
            "manager-routine",
            &[
                ("warm", "Routine while warm"),
                ("next", "Routine at the next wake"),
            ],
            Some(routine.unwrap_or("warm")),
            |value| json!({ "wake": { "routine": value } }),
        ))
        .child(muted(k, quiet))
        .child(heading(k, "Check-in"))
        .child(chosen(
            k,
            "manager-check-in",
            &[("off", "Off"), ("30m", "30 min"), ("2h", "2 h")],
            Some(check_in.unwrap_or("off")),
            |value| json!({ "wake": { "checkIn": value } }),
        ))
}

fn header(app: &App, k: &Kit, face: &ProjectManager, layer: &mut Vec<El>) -> El {
    let manager = &app.pages.manager;
    let Some(machine) = app.manager_host() else {
        return row();
    };
    let set = manager.choice(face);
    let mut selects = agents::manager_selects(&app.pages.settings.catalogues, machine, &set);
    let saving = manager.saving();
    if saving || (!manager.choice_ready() && !selects.harness.reading) {
        selects.harness.disabled = true;
        selects.model.disabled = true;
        selects.effort.disabled = true;
    }
    let picker = AgentPicker {
        open: manager.picker,
        menu_mut: |app: &mut App| &mut app.pages.manager.picker,
        model_menu: &manager.model_menu,
        model_menu_mut: |app| &mut app.pages.manager.model_menu,
        placement: Placement::BottomStart,
    };
    let whose = if face.overridden {
        "Overridden for this Project"
    } else {
        "Your default"
    };
    row()
        .key("manager-header")
        .w_full()
        .flex_wrap()
        .gap(4.0)
        .center_y()
        .on_layout(|app: &mut App, _| app.read_manager_catalogues())
        .child(picker.menu(
            k,
            layer,
            Pick::Harness,
            "manager-harness",
            &selects.harness,
            |app, value| app.pick_manager(Pick::Harness, value),
        ))
        .child(
            picker.model(k, layer, "manager-model", &selects.model, |app, value| {
                app.pick_manager(Pick::Model, value)
            }),
        )
        .child(picker.menu(
            k,
            layer,
            Pick::Effort,
            "manager-effort",
            &selects.effort,
            |app, value| app.pick_manager(Pick::Effort, value),
        ))
        .child(
            text(whose)
                .key("manager-whose")
                .label(whose)
                .font(k.ty.text_small_medium)
                .color(k.c.text_muted),
        )
        .children(face.overridden.then(|| {
            button(k, "manager-default", "Back to default", |app| {
                app.manager_set(json!({ "default": true }))
            })
            .disabled(saving)
        }))
        .children(
            (!manager.reading && matches!(manager.read, Some(Err(_))))
                .then(|| button(k, "manager-retry", "Retry reading Manager", Manager::read)),
        )
}

fn agent(app: &App, k: &Kit, face: &ProjectManager, read: &ManagerSuccess, now: f64) -> El {
    let chain = read.agent.iter().map(|entry| {
        let mut said = format!("{} · {}", harness_name(&entry.harness), entry.model);
        if let Some(effort) = entry.effort.clone() {
            said.push_str(&format!(" · {effort}"));
        }
        if entry.running {
            said.push_str(" · running");
        }
        if let Some(why) = entry.why.clone() {
            said.push_str(&format!(" ({why})"));
        }
        muted(k, said)
    });
    let usage = &read.usage;
    let mut used = format!(
        "{} turns today · {} tokens",
        usage.turns,
        tokens(usage.tokens)
    );
    if let Some(per_turn) = usage.per_turn {
        used.push_str(&format!(" · {per_turn:.1} events per turn"));
    }
    let rotations = read.rotations.iter().rev().map(|rotation| {
        muted(
            k,
            format!(
                "{} · {} · {} · {}",
                ago(&rotation.at, now),
                rotation_said(&rotation.cause),
                harness_name(&rotation.harness),
                rotation.model
            ),
        )
    });
    panel(k, "manager-agent", "Agent")
        .child(heading(k, "Harness, model and effort"))
        .children(chain)
        .child(heading(k, "Fallbacks"))
        .child(
            TextInput::new(&app.pages.manager.fallbacks)
                .label("Fallbacks, comma-separated")
                .placeholder("fallbacks, comma-separated")
                .on_edit(|app: &mut App| &mut app.pages.manager.fallbacks)
                .build(k)
                .key("manager-fallbacks-input"),
        )
        .child(button(k, "manager-override", "Override", |app| {
            if let Some(fallbacks) = app.pages.manager.changed_fallbacks() {
                app.manager_set(json!({ "fallbacks": fallbacks }));
            }
        }))
        .child(heading(k, "Usage"))
        .child(muted(k, used))
        .children(
            window_said(app, face, now)
                .map(|said| muted(k, said.clone()).key("manager-window").label(said)),
        )
        .child(heading(k, "Rotations"))
        .children(
            read.rotations
                .is_empty()
                .then(|| muted(k, "Not rotated yet.")),
        )
        .children(rotations)
        .child(button(k, "manager-rotate", "Rotate now", |app| {
            app.manager_act(json!({ "_tag": "ManagerRotate" }))
        }))
}

fn pane(app: &App, k: &Kit, face: &ProjectManager, layer: &mut Vec<El>) -> El {
    let (installation, machine) = app.manager_machine().unwrap_or_default();
    let state = match face.state {
        ManagerState::Working | ManagerState::Woken => "working",
        ManagerState::Waiting => "blocked",
        ManagerState::Asleep => "idle",
    };
    let framed = Framed {
        label: "Project Manager".into(),
        state: state.into(),
        runs: Some(format!(
            "{} · {} · {}",
            harness_name(&face.harness),
            face.model,
            face.effort
        )),
        installation,
        machine,
        narrow: false,
        split: None,
        menu_open: app.pages.manager.menu,
        pops: false,
        attach: None,
    };
    let lead = text("Project Manager")
        .font(k.ty.text_xsmall_medium)
        .color(k.c.text_base)
        .px(6.0);
    pane_frame(app, Side::Manager, framed, lead, k, layer)
}

pub fn view(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    if !app.board.notices.is_empty() {
        layer.push(crate::board::view::notices(app, k));
    }
    let Some(face) = app
        .pages
        .manager
        .project
        .as_ref()
        .and_then(|scope| app.manager_face(scope))
    else {
        return muted(k, "This Project has no Project Manager running.");
    };
    let now = app.board.now();
    let fallback = face.fallback.as_ref().map(|fallback| {
        let said = format!(
            "Moved to {} · {}: {}",
            harness_name(&face.harness),
            face.model,
            fallback.why
        );
        toned(k, said.clone(), Tone::Warn)
            .key("manager-fallback")
            .role("status")
            .label(said)
    });
    let side = match (&app.pages.manager.tab, &app.pages.manager.read) {
        (Tab::Handover, _) => handover(app, k),
        (_, None) => reading(k, "Reading the Project Manager…"),
        (_, Some(Err(why))) => toned(k, why.clone(), Tone::Bad),
        (Tab::News, Some(Ok(read))) => news(read, face, k, now),
        (Tab::Agent, Some(Ok(read))) => agent(app, k, face, read, now),
    };
    col()
        .key("manager-page")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .padding(20.0)
        .gap(12.0)
        .child(header(app, k, face, layer))
        .child(strip(app, k, face))
        .children(fallback)
        .child(
            row()
                .grow(1.0)
                .min_h(0.0)
                .w_full()
                .gap(16.0)
                .child(pane(app, k, face, layer))
                .child(
                    col()
                        .key("manager-side")
                        .w(380.0)
                        .min_h(0.0)
                        .gap(12.0)
                        .scroll(rune::ScrollSpec {
                            stick_bottom: false,
                        })
                        .child(tabs(app, k))
                        .child(side),
                ),
        )
}

fn manager_status(state: &ManagerState) -> Status {
    match state {
        ManagerState::Asleep => Status::Idle,
        ManagerState::Woken | ManagerState::Working => Status::Running,
        ManagerState::Waiting => Status::Ask,
    }
}

pub fn manager_said(face: &ProjectManager) -> String {
    format!("Project Manager: {}", state_said(&face.state))
}

/// A Manager's state as one glyph, named for a screen reader.
pub fn manager_glyph(k: &Kit, face: &ProjectManager, size: f32) -> El {
    glyph(manager_status(&face.state), size, k).label(manager_said(face))
}

pub fn rail(
    app: &App,
    k: &Kit,
    scope: &Scope,
    face: &ProjectManager,
    narrow: bool,
    layer: &mut Vec<El>,
) -> El {
    let needs = crate::board::model::needs_of(&app.machines, scope);
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(manager_glyph(k, face, 16.0))
        .child(
            text("Project Manager")
                .role("heading")
                .font(k.ty.body_medium)
                .color(k.c.text_strong)
                .grow(1.0)
                .shrink(),
        )
        .child(button(k, "manager-rail-open", "Open", |app| {
            app.open_page(Page::Manager)
        }));
    let shown = &app.pages.manager;
    let read = shown
        .read
        .as_ref()
        .filter(|_| shown.project.as_ref() == Some(scope))
        .and_then(|read| read.as_ref().ok());
    let woke = muted(k, woke_said(app, face, app.board.now(), read)).key("manager-rail-woke");
    let waits = (needs > 0).then(|| {
        row().child(button(
            k,
            "manager-rail-waits",
            &format!("{needs} waiting on you"),
            |app| app.open_page(Page::Manager),
        ))
    });
    let rail = panel(k, "manager-rail", "Project Manager")
        .padding(12.0)
        .child(head)
        .children((!narrow).then(|| header(app, k, face, layer)))
        .child(woke)
        .children(waits);
    if narrow {
        return rail;
    }
    let handover = match (&shown.project, &shown.handover) {
        (Some(read), Some(Ok(said))) if read == scope => {
            let short: Vec<&str> = said
                .lines()
                .filter(|line| !line.trim().is_empty())
                .take(4)
                .collect();
            Some(super::common::code(k, short.join("\n")).key("manager-rail-handover"))
        }
        _ => None,
    };
    let ask = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(
            TextInput::new(&app.pages.manager.ask)
                .label("Ask or tell the Project Manager")
                .placeholder("Ask or tell the Project Manager…")
                .on_edit(|app: &mut App| &mut app.pages.manager.ask)
                .on_change(|app: &mut App, _| app.pages.manager.edits += 1)
                .on_submit(|app: &mut App, _| app.ask_manager())
                .build(k)
                .key("manager-ask")
                .grow(1.0),
        )
        .child(
            Button::new("Send")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .disabled(
                    face.paused
                        || app.pages.manager.asking
                        || app.pages.manager.ask.text.trim().is_empty(),
                )
                .on_press(App::ask_manager)
                .build(k)
                .key("manager-ask-send"),
        );
    rail.w(320.0).children(handover).child(ask)
}
