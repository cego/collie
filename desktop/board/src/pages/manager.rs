//! A Project's Project Manager tab: its state strip, its terminal, and the Handover, News &
//! wakes and Agent side tabs read from the host's `manager` call.

use super::clock::{ago, epoch_ms};
use super::common::{Tone, heading, muted, panel, toned};
use super::settings::agents::harness_name;
use crate::App;
use crate::board::model::Scope;
use crate::calls::CallError;
use crate::record::view::{Framed, pane_frame, segment, segments};
use crate::shell::Page;
use crate::shell::panes::{Held, Side};
use collie_desktop_protocol::generated::{
    ManagerRotation, ManagerState, ManagerSuccess, ManagerWokenBy, ProjectManager, TerminalPayload,
};
use rune::{El, TextEdit, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Spinner, TextInput};
use serde_json::{Value, json};
use std::collections::HashSet;

/// How long after a turn ends its prompt cache stays warm.
const WARM_MS: f64 = 5.0 * 60_000.0;
const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tab {
    #[default]
    Handover,
    News,
    Agent,
}

#[derive(Default)]
pub struct Manager {
    pub project: Option<Scope>,
    reads: u64,
    pub read: Option<Result<ManagerSuccess, String>>,
    pub handover: Option<Result<String, String>>,
    pub tab: Tab,
    pub agent: TextEdit,
    pub fallbacks: TextEdit,
    pub menu: bool,
    /// Projects whose host refused the `manager` call: they draw no Project Manager tab.
    pub refused: HashSet<Scope>,
}

impl Manager {
    pub fn opened(app: &mut App) {
        let state = &mut app.pages.manager;
        state.reads += 1;
        state.project = app.nav.scope.clone();
        state.read = None;
        state.handover = None;
        state.menu = false;
        let (reads, Some(project)) = (state.reads, state.project.clone()) else {
            return;
        };
        app.manager_act(json!({ "_tag": "ManagerOpen" }));
        app.attach_manager();
        let Some(core) = &app.core else { return };
        let payload = json!({ "installation": project.installation, "project": project.id });
        let asked = project.clone();
        core.request(
            "manager",
            payload.clone(),
            move |app: &mut App, read: Result<ManagerSuccess, CallError>| {
                if app.pages.manager.reads != reads {
                    return;
                }
                if read.is_err() {
                    app.pages.manager.refused.insert(asked);
                    if app.nav.page == Page::Manager {
                        app.open_page(Page::Board);
                    }
                    return;
                }
                app.pages.manager.read = Some(read.map_err(|why| why.0));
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

impl App {
    /// The served face of the Project whose Manager tab is shown, while its host serves one.
    pub fn manager_face(&self, scope: &Scope) -> Option<&ProjectManager> {
        if self.pages.manager.refused.contains(scope) {
            return None;
        }
        self.project_of(scope)?.1.manager.as_ref()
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
        let Some(go_to) = &self.go_to else { return };
        let machine = self
            .machines
            .iter()
            .find(|shown| shown.machine.installation == project.installation)
            .map_or(project.installation.clone(), |shown| {
                shown.machine.name.clone()
            });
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
        ManagerWokenBy::Turn => "News held through its turn",
        ManagerWokenBy::Tell => "a message",
        ManagerWokenBy::CheckIn => "its check-in",
        ManagerWokenBy::Resume => "its resume",
        ManagerWokenBy::Rotate => "its rotation",
    }
}

fn woke_said(face: &ProjectManager, now: f64) -> String {
    let woke = face
        .woke
        .as_ref()
        .map(|woke| format!("{} by {}", ago(&woke.at, now), woken_by(&woke.by)));
    match (&face.state, woke) {
        (ManagerState::Asleep, Some(woke)) => format!("Wakes on News · last woken {woke}"),
        (ManagerState::Asleep, None) => "Wakes on News · not woken yet".into(),
        (_, Some(woke)) => format!("Woken {woke}"),
        (_, None) => "Woken".into(),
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
                .child(stat(k, "manager-woke", woke_said(face, now))),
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
        .child(button(k, "manager-wake", "Wake now", |app| {
            app.manager_act(json!({ "_tag": "ManagerTell" }))
        }))
        .child(button(
            k,
            "manager-pause",
            if paused { "Resume" } else { "Pause" },
            move |app| app.manager_set(json!({ "paused": !paused })),
        ))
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

fn news(read: &ManagerSuccess, k: &Kit, now: f64) -> El {
    let item = |text_: &str| muted(k, format!("· {text_}"));
    let wakes = read.wakes.iter().rev().map(|wake| {
        let mut said = format!("{} by {}", ago(&wake.at, now), woken_by(&wake.by));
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
        collie_desktop_protocol::generated::Routine::Warm => "warm",
        collie_desktop_protocol::generated::Routine::Next => "next",
    });
    let check_in = policy.check_in.as_ref().map(|c| match c {
        collie_desktop_protocol::generated::CheckIn::Off => "off",
        collie_desktop_protocol::generated::CheckIn::Every30m => "30m",
        collie_desktop_protocol::generated::CheckIn::Every2h => "2h",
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
        .child(muted(
            k,
            "Urgent News wakes it at once. Routine News goes at once only while its last turn ended within the last 5 minutes and outside quiet hours; otherwise it waits for the next wake.",
        ))
        .child(chosen(
            k,
            "manager-routine",
            &[("warm", "Routine while warm"), ("next", "Routine at the next wake")],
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

fn agent(app: &App, k: &Kit, face: &ProjectManager, read: &ManagerSuccess, now: f64) -> El {
    let whose = if face.overridden {
        "Overridden for this Project"
    } else {
        "Your default"
    };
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
    let input = |key: &str, label: &str, edit: &TextEdit, lens: fn(&mut App) -> &mut TextEdit| {
        TextInput::new(edit)
            .label(label.to_string())
            .placeholder(label.to_string())
            .on_edit(lens)
            .build(k)
            .key(key.to_string())
    };
    let effort = face.effort.clone();
    panel(k, "manager-agent", "Agent")
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(heading(k, "Harness, model and effort"))
                .child(
                    text(whose)
                        .key("manager-whose")
                        .label(whose)
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_muted),
                ),
        )
        .children(chain)
        .child(
            col()
                .gap(8.0)
                .w_full()
                .child(input(
                    "manager-agent-input",
                    "harness/model",
                    &app.pages.manager.agent,
                    |app| &mut app.pages.manager.agent,
                ))
                .child(input(
                    "manager-fallbacks-input",
                    "fallbacks, comma-separated",
                    &app.pages.manager.fallbacks,
                    |app| &mut app.pages.manager.fallbacks,
                ))
                .child(button(k, "manager-override", "Override", |app| {
                    let state = &app.pages.manager;
                    let agent = state.agent.text.trim().to_string();
                    let fallbacks: Vec<String> = state
                        .fallbacks
                        .text
                        .split(',')
                        .map(|one| one.trim().to_string())
                        .filter(|one| !one.is_empty())
                        .collect();
                    let mut set = json!({});
                    if !agent.is_empty() {
                        set["agent"] = json!(agent);
                    }
                    if !fallbacks.is_empty() {
                        set["fallbacks"] = json!(fallbacks);
                    }
                    if set.as_object().is_some_and(|set| !set.is_empty()) {
                        app.manager_set(set);
                    }
                })),
        )
        .child(segments(k).children(EFFORTS.iter().map(|value| {
            segment(value.to_string(), effort == *value, k)
                .key(format!("manager-effort-{value}"))
                .role("radio")
                .label(format!("Effort {value}"))
                .on_press(move |app: &mut App| app.manager_set(json!({ "effort": value })))
        })))
        .children(face.overridden.then(|| {
            button(k, "manager-default", "Back to default", |app| {
                app.manager_set(json!({ "default": true }))
            })
        }))
        .child(heading(k, "Usage"))
        .child(muted(k, used))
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
    let (installation, machine) = app
        .pages
        .manager
        .project
        .as_ref()
        .map(|scope| {
            let machine = app
                .machines
                .iter()
                .find(|shown| shown.machine.installation == scope.installation)
                .map_or(scope.installation.clone(), |shown| {
                    shown.machine.name.clone()
                });
            (scope.installation.clone(), machine)
        })
        .unwrap_or_default();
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
        (Tab::News, Some(Ok(read))) => news(read, k, now),
        (Tab::Agent, Some(Ok(read))) => agent(app, k, face, read, now),
    };
    col()
        .key("manager-page")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .padding(20.0)
        .gap(12.0)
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
