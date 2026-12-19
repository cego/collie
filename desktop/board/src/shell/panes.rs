//! Go to pane in the app: a pane's `terminal` stream opened on the core, what it says applied
//! to the terminal it was opened for.

use crate::calls::Post;
use crate::{App, GoTo};
use collie_desktop_protocol::client::{Client, RpcError};
use collie_desktop_protocol::generated::TerminalEvent;
use collie_desktop_terminal::pane::Pane;
use collie_desktop_terminal::view::Tab;
use std::ops::{Deref, DerefMut};

/// Where a pane is drawn: the Terminal tab's shown tab, beside it in a split, in a Flow Step's
/// Terminal part, or in the `n`th pop-out window.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Side {
    #[default]
    Shown,
    Beside,
    Step,
    Popped(usize),
    Manager,
}

pub const POP_OUTS: usize = 16;

/// What a popped-out pane's frame names, kept from the record it left, which may close.
pub struct Out {
    pub label: String,
    pub installation: String,
    pub machine: String,
    pub runs: Option<String>,
    pub menu: bool,
    /// A Task chat's attach command, which its menu copies.
    pub attach: Option<String>,
    pub chat_task: Option<String>,
}

/// What the app asks of a pop-out window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Window {
    Open,
    Focus,
    Close,
}

/// Opens the `n`th pop-out window under a title, or focuses or closes it.
pub type PopWindow = Box<dyn Fn(usize, Window, &str)>;

/// A pane attached on the core: its terminal, the `opened` count that is its pane id, the
/// agent it shows (the one asked for, then the one the core focused) and its Run, and what
/// became of the files last given to it. A Task chat has no Run: `agent` names its terminal.
pub struct Held {
    pub id: u64,
    pub agent: Option<String>,
    pub run: Option<String>,
    pub said: Option<String>,
    pub tab: Tab,
}

impl Deref for Held {
    type Target = Tab;
    fn deref(&self) -> &Tab {
        &self.tab
    }
}

impl DerefMut for Held {
    fn deref_mut(&mut self) -> &mut Tab {
        &mut self.tab
    }
}

/// What a pane's `terminal` stream said.
#[derive(Debug)]
pub enum Heard {
    Event(TerminalEvent),
    /// It failed, in the core's words.
    Failed(String),
    /// It ended, whether or not it said why.
    Closed,
}

/// Opens each pane on the live core: its stream is read off the view's thread, and every
/// event, its failure and its end are posted to the app.
pub fn opener(client: Client, post: Post<App>) -> GoTo {
    Box::new(move |payload, machine, opened| {
        let (cols, rows) = (payload.cols as u16, payload.rows as u16);
        let (pane, frames) = Pane::open(&client, payload);
        let post = post.clone();
        std::thread::spawn(move || {
            for event in frames {
                let heard = match event {
                    Ok(event) => Heard::Event(event),
                    Err(RpcError::Failed(failed)) => Heard::Failed(failed.reason),
                    Err(other) => Heard::Failed(other.to_string()),
                };
                post(Box::new(move |app: &mut App| app.pane_heard(opened, heard)));
            }
            post(Box::new(move |app: &mut App| {
                app.pane_heard(opened, Heard::Closed)
            }));
        });
        Tab::new(Some(pane), machine, cols, rows)
    })
}

/// Why a pane did not connect or ended, in words that say what broke: a failure of the
/// socket to a Machine's core names that connection rather than only its error.
pub fn plainly(reason: &str, machine: &str) -> String {
    if reason.to_lowercase().contains("socket") {
        format!("the connection to {machine}'s terminal broke ({reason})")
    } else {
        reason.to_string()
    }
}

impl App {
    /// The board's status of `name`, a Task chat's terminal or a Run's agent on `installation`.
    pub(crate) fn served_state(&self, installation: &str, name: &str) -> Option<String> {
        self.machines
            .iter()
            .filter(|m| m.machine.installation == installation)
            .flat_map(|m| &m.cards)
            .find_map(|task| {
                let chat = task.chat.as_ref().filter(|chat| chat.terminal == name);
                let agent = task.agents.iter().find(|agent| agent.name == name);
                chat.map(|chat| chat.status.clone())
                    .or_else(|| agent.map(|agent| agent.status.clone()))
            })
    }

    pub fn pane(&self, side: Side) -> Option<&Held> {
        match side {
            Side::Shown => self.terminal.as_ref(),
            Side::Beside => self.beside.as_ref(),
            Side::Step => self.step.as_ref(),
            Side::Manager => self.manager.as_ref(),
            Side::Popped(n) => self.popped.get(n)?.as_ref(),
        }
    }

    pub fn pane_mut(&mut self, side: Side) -> Option<&mut Held> {
        self.slot(side).as_mut()
    }

    pub(crate) fn slot(&mut self, side: Side) -> &mut Option<Held> {
        match side {
            Side::Shown => &mut self.terminal,
            Side::Beside => &mut self.beside,
            Side::Step => &mut self.step,
            Side::Manager => &mut self.manager,
            Side::Popped(n) => &mut self.popped[n],
        }
    }

    /// The held pane whose id is `opened`; none once it was replaced or given back.
    pub(crate) fn held_mut(&mut self, opened: u64) -> Option<&mut Held> {
        [
            &mut self.terminal,
            &mut self.beside,
            &mut self.step,
            &mut self.manager,
        ]
        .into_iter()
        .chain(self.popped.iter_mut())
        .flatten()
        .find(|held| held.id == opened)
    }

    /// What the `opened`th terminal's stream said; a terminal since replaced hears nothing.
    pub fn pane_heard(&mut self, opened: u64, heard: Heard) {
        let mut sending = self.sending.take();
        let manager = self
            .manager
            .as_ref()
            .is_some_and(|held| held.id == opened)
            .then(|| self.pages.manager.project.clone())
            .flatten();
        let mut untold = None;
        let installation = if self.manager.as_ref().is_some_and(|held| held.id == opened) {
            self.pages
                .manager
                .project
                .as_ref()
                .map(|p| p.installation.clone())
        } else {
            self.record.open.as_ref().map(|r| r.installation.clone())
        };
        let Some(held) = self.held_mut(opened) else {
            self.sending = sending;
            return;
        };
        match heard {
            Heard::Event(event) => {
                let drawn = matches!(event, TerminalEvent::Frame(_));
                if let TerminalEvent::Opened(open) = &event
                    && let Some(agent) = &open.at.agent
                {
                    held.agent = Some(agent.clone());
                }
                held.tab.shown(event);
                let due = sending.as_ref().is_some_and(|s| {
                    drawn
                        && held.agent.as_deref() == Some(s.terminal.as_str())
                        && installation.as_deref() == Some(s.installation.as_str())
                });
                if due && let Some(s) = sending.take() {
                    held.paste(&s.text);
                }
            }
            ended => {
                if sending
                    .as_ref()
                    .is_some_and(|s| held.agent.as_deref() == Some(s.terminal.as_str()))
                    && let Some(s) = sending.take()
                {
                    untold = manager.map(|scope| (scope, s.text));
                }
                match ended {
                    Heard::Failed(why) => held.tab.failed_with(why),
                    _ => held.tab.closed(),
                }
            }
        }
        self.sending = sending;
        if let Some((scope, text)) = untold {
            self.tell_manager(&scope, text.trim_end().to_string());
        }
    }
}

pub use crate::record::view::popped;

/// The pop-out slot of the window keyed `key`, as `window` keys it.
pub fn popped_slot(key: Option<&str>) -> Option<usize> {
    key?.strip_prefix("pane-")?.parse().ok()
}

/// A pop-out window's own keys, which Rune offers first while nothing has focus: they go to
/// its pane, as the main window's go to the record's.
fn popped_key(app: &mut App, key: &rune::KeyEvent, tx: &mut rune::Tx) -> bool {
    use collie_desktop_terminal::view::Keyed;
    let Some(n) = popped_slot(tx.window_key()) else {
        return false;
    };
    let Some(held) = app.popped[n].as_mut().filter(|_| key.key != rune::Key::Tab) else {
        return false;
    };
    if crate::shell::files::is_ctrl_v(key) {
        let key = key.clone();
        tx.read_clipboard(move |app: &mut App, held, _| {
            app.ctrl_v_into(Side::Popped(n), &key, held)
        });
        return true;
    }
    match held.tab.key(key) {
        Keyed::Passed => false,
        Keyed::Taken => true,
        Keyed::Copy(text) => {
            tx.copy(text);
            true
        }
        Keyed::Paste => {
            tx.request_paste();
            true
        }
    }
}

fn popped_closed(app: &mut App, tx: &mut rune::Tx) {
    if let Some(n) = popped_slot(tx.window_key()) {
        app.pop_closed(n);
    }
}

/// The `n`th pop-out window over the app's own state; closing it gives its pane back.
pub fn window(n: usize, title: &str) -> rune::SharedWindowSpec<App> {
    rune::SharedWindowSpec::new(format!("pane-{n}"), title, (960.0, 640.0), popped)
        .min_size((560.0, 320.0))
        .on_key(popped_key)
        .on_focus(popped_focus)
        .on_close(popped_closed)
}

fn popped_focus(app: &mut App, focused: bool, tx: &mut rune::Tx) {
    let Some(n) = popped_slot(tx.window_key()) else {
        return;
    };
    if focused {
        app.popped_focus = Some(n);
    } else if app.popped_focus == Some(n) {
        app.popped_focus = None;
    }
    app.task_chat_keys();
}
