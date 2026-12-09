//! Go to pane in the app: a pane's `terminal` stream opened on the core, what it says applied
//! to the terminal it was opened for.

use crate::calls::Post;
use crate::{App, GoTo};
use collie_desktop_protocol::client::{Client, RpcError};
use collie_desktop_protocol::generated::TerminalEvent;
use collie_desktop_terminal::pane::Pane;
use collie_desktop_terminal::view::Tab;
use std::ops::{Deref, DerefMut};

/// Where a pane of the record is drawn: the Terminal tab's shown tab, beside it in a split, or
/// in a Flow Step's Terminal part.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Side {
    #[default]
    Shown,
    Beside,
    Step,
}

/// A pane attached on the core: its terminal, the `opened` count that is its pane id, the
/// agent it shows (the one asked for, then the one the core focused) and its Run, and what
/// became of the files last given to it.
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
    pub fn pane(&self, side: Side) -> Option<&Held> {
        match side {
            Side::Shown => self.terminal.as_ref(),
            Side::Beside => self.beside.as_ref(),
            Side::Step => self.step.as_ref(),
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
        }
    }

    /// The held pane whose id is `opened`; none once it was replaced or given back.
    pub(crate) fn held_mut(&mut self, opened: u64) -> Option<&mut Held> {
        [&mut self.terminal, &mut self.beside, &mut self.step]
            .into_iter()
            .flatten()
            .find(|held| held.id == opened)
    }

    /// What the `opened`th terminal's stream said; a terminal since replaced hears nothing.
    pub fn pane_heard(&mut self, opened: u64, heard: Heard) {
        let Some(held) = self.held_mut(opened) else {
            return;
        };
        match heard {
            Heard::Event(event) => {
                if let TerminalEvent::Opened(open) = &event
                    && let Some(agent) = &open.at.agent
                {
                    held.agent = Some(agent.clone());
                }
                held.tab.shown(event);
            }
            Heard::Failed(why) => held.tab.failed_with(why),
            Heard::Closed => held.tab.closed(),
        }
    }
}
