//! "Send to…": a Task's reference, `<machine>:<task id>`, typed into a drawn pane or a live
//! Task chat as one paste with a trailing space and no Enter.

use crate::App;
use crate::board::model::{Scope, card_key};
use crate::shell::panes::Side;
use rune::{El, Tx, col};
use rune_kit::{Button, ButtonVariant, Dialog as Modal, Kit};

/// Where a reference can be sent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum To {
    Pane(Side),
    /// The live Task chat of the Task `task`, which is opened first.
    Chat {
        installation: String,
        task: String,
    },
    /// The Project Manager of the reference's Project, whose tab is opened first.
    Manager(Scope),
}

/// A pane drawn now: where, the agent or Task chat terminal it shows and what names it.
pub struct Drawn {
    pub side: Side,
    pub installation: String,
    pub task: Option<String>,
    pub name: String,
    pub label: String,
    pub machine: String,
}

/// A reference waiting for the Task chat it was sent to to open.
pub struct Sending {
    pub installation: String,
    pub terminal: String,
    pub text: String,
}

impl App {
    /// Offers the card `key`'s reference to the terminals there are.
    pub fn send_card_to(&mut self, key: &str) {
        self.board.menu = None;
        if let Some(card) = self.placed_by(key) {
            self.send_to = Some(format!("{}:{}", card.machine, card.task.id));
        }
    }

    /// Offers the open record's Task reference to the terminals there are.
    pub fn send_record_to(&mut self) {
        let reference = self
            .record
            .open
            .as_ref()
            .and_then(|record| Some(format!("{}:{}", record.machine, record.task.as_deref()?)));
        if reference.is_some() {
            self.send_to = reference;
        }
    }

    /// Each pane drawn now, in the record and in pop-out windows.
    pub(crate) fn drawn_panes(&self) -> Vec<Drawn> {
        let record = self.record.open.as_ref();
        let tabs = self.terminal_tabs();
        let record_task = self.task_of_record().map(|task| task.name.clone());
        let record_sides = [Side::Shown, Side::Beside, Side::Step]
            .into_iter()
            .filter_map(|side| {
                let record = record?;
                let name = self.pane(side)?.agent.clone()?;
                let label = tabs
                    .iter()
                    .find(|tab| tab.name == name)
                    .map_or_else(|| "Agent".to_string(), |tab| tab.label.clone());
                Some(Drawn {
                    side,
                    installation: record.installation.clone(),
                    task: record_task.clone(),
                    name,
                    label,
                    machine: record.machine.clone(),
                })
            });
        let popped = (0..self.pop_outs.len()).filter_map(|n| {
            let out = self.pop_outs[n].as_ref()?;
            let name = self.pane(Side::Popped(n))?.agent.clone()?;
            Some(Drawn {
                side: Side::Popped(n),
                installation: out.installation.clone(),
                task: self.task_drawing(&out.installation, &name),
                name,
                label: out.label.clone(),
                machine: out.machine.clone(),
            })
        });
        record_sides.chain(popped).collect()
    }

    fn task_drawing(&self, installation: &str, name: &str) -> Option<String> {
        self.machines
            .iter()
            .filter(|m| m.machine.installation == installation)
            .flat_map(|m| &m.cards)
            .find(|task| {
                task.chat.as_ref().is_some_and(|chat| chat.terminal == name)
                    || task.agents.iter().any(|agent| agent.name == name)
            })
            .map(|task| task.name.clone())
    }

    pub(crate) fn focus_pane(&mut self, side: Side, tx: &mut Tx) {
        match side {
            Side::Shown | Side::Beside => self.focus_side(side),
            Side::Popped(n) => self.show_pop_out(n),
            Side::Manager => {}
            Side::Step => {
                // A Step's grid takes keys only while it holds the window's focus.
                tx.focus("terminal-grid", false);
                if let Some(held) = self.pane_mut(side) {
                    held.focus(true);
                }
            }
        }
    }

    /// Each place the reference can go, as the list names it: the drawn panes, then each live
    /// Task chat not drawn.
    pub fn send_targets(&self) -> Vec<(To, String)> {
        let mut drawn: Vec<(String, String)> = Vec::new();
        let mut targets = Vec::new();
        for pane in self.drawn_panes() {
            let state = self
                .served_state(&pane.installation, &pane.name)
                .unwrap_or_default();
            let status = crate::record::view::agent_status(&state).1;
            targets.push((
                To::Pane(pane.side),
                format!("{} on {}, {status}", pane.label, pane.machine),
            ));
            drawn.push((pane.installation, pane.name));
        }
        for shown in &self.machines {
            let installation = &shown.machine.installation;
            for task in &shown.cards {
                let Some(chat) = &task.chat else { continue };
                if drawn.contains(&(installation.clone(), chat.terminal.clone())) {
                    continue;
                }
                let status = crate::record::view::agent_status(&chat.status).1;
                targets.push((
                    To::Chat {
                        installation: installation.clone(),
                        task: task.id.clone(),
                    },
                    format!(
                        "Task chat of {} on {}, {status}",
                        task.name, shown.machine.name
                    ),
                ));
            }
        }
        if let Some((scope, name)) = self
            .send_to
            .as_deref()
            .and_then(|r| self.project_of_reference(r))
            && let Some(face) = self.manager_face(&scope)
        {
            let machine = self.machine_name(&scope.installation);
            targets.push((
                To::Manager(scope.clone()),
                format!(
                    "Project Manager of {name} on {machine}, {}",
                    crate::pages::manager::manager_said(face)
                ),
            ));
        }
        targets
    }

    fn project_of_reference(&self, reference: &str) -> Option<(Scope, String)> {
        let placed = self
            .placed()
            .into_iter()
            .find(|p| format!("{}:{}", p.machine, p.task.id) == reference)?;
        let project = placed.task.project_id.clone()??;
        let scope = Scope {
            installation: project.installation,
            id: project.id,
        };
        let name = self.project_of(&scope)?.1.name.clone();
        Some((scope, name))
    }

    /// Types the reference into the chosen terminal and shows it.
    pub fn send_reference(&mut self, to: To, tx: &mut Tx) {
        let Some(text) = self.send_to.take().map(|reference| format!("{reference} ")) else {
            return;
        };
        match to {
            To::Pane(side) => {
                if let Some(held) = self.pane_mut(side) {
                    held.paste(&text);
                }
                self.focus_pane(side, tx);
            }
            To::Chat { installation, task } => {
                let terminal = self
                    .machines
                    .iter()
                    .filter(|m| m.machine.installation == installation)
                    .flat_map(|m| &m.cards)
                    .find(|card| card.id == task)
                    .and_then(|card| card.chat.as_ref())
                    .map(|chat| chat.terminal.clone());
                let Some(terminal) = terminal else { return };
                self.open_card(&card_key(&installation, &task));
                self.sending = Some(Sending {
                    installation,
                    terminal,
                    text,
                });
                self.chat_about_task();
            }
            To::Manager(scope) => self.paste_to_manager(&scope, text),
        }
    }
}

pub fn dialog(app: &App, k: &Kit, layer: &mut Vec<El>) {
    if app.send_to.is_none() {
        return;
    }
    let list = col()
        .key("send-to-list")
        .role("list")
        .label("Terminals")
        .gap(4.0)
        .padding(16.0)
        .pt(0.0)
        .children(app.send_targets().into_iter().map(|(to, label)| {
            let key = match &to {
                To::Pane(side) => format!("send-to-pane-{side:?}"),
                To::Chat { installation, task } => format!("send-to-chat-{installation}-{task}"),
                To::Manager(scope) => {
                    format!("send-to-manager-{}-{}", scope.installation, scope.id)
                }
            };
            Button::new(label)
                .variant(ButtonVariant::Ghost)
                .expanded(true)
                .on_press_tx(move |app: &mut App, tx: &mut Tx| app.send_reference(to.clone(), tx))
                .build(k)
                .key(key)
        }));
    Modal::new("send-to", "Send to…".to_string())
        .open(true)
        .fit()
        .child(list)
        .on_close(|app: &mut App| app.send_to = None)
        .build(collie_desktop_theme::dialog(k.dark), layer);
}
