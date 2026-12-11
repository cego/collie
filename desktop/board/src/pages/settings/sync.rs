//! The settings-sync panel: what stops the Flock's settings syncing, in one sentence, with
//! its one fix. The design is `js/settings.js` `fixSync` and the Machines callout.

use super::model::Reached;
use super::registry;
use crate::App;
use crate::status::{Status, glyph};
use collie_desktop_protocol::generated::{FlockSettingsSuccess, Setting as Held};
use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, Collapsible, ControlSize, Kit};
use serde_json::json;

/// Settings Collie has retired; a Machine refuses every setting while the Flock's settings
/// hold one.
pub const RETIRED: [&str; 3] = ["agent_sessions", "inline_plan", "slice_path"];

/// What Desktop itself tells a Machine's row while an edit is on its way.
const PENDING: &str = "Delivery pending";

#[derive(Clone, Debug, PartialEq)]
pub enum Block {
    Retired(String),
    Unknown(String),
    Refused { machine: String, reason: String },
}

impl Block {
    pub fn said(&self) -> String {
        match self {
            Block::Retired(key) => format!(
                "Settings don't sync: the Flock's settings hold {key}, a setting Collie has retired."
            ),
            Block::Unknown(key) => format!(
                "The Flock's settings hold {key}, a setting this Desktop doesn't know; it may be a newer Collie's, so update this Desktop."
            ),
            Block::Refused { machine, reason } => {
                format!("Settings didn't sync to {machine}: {reason}")
            }
        }
    }
}

fn reach_key(key: &str) -> bool {
    let mut parts = key.splitn(3, '.');
    parts.next() == Some("launch_reach")
        && parts.next().is_some_and(|workflow| {
            workflow.starts_with(|c: char| c.is_ascii_lowercase())
                && workflow
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        })
        && parts
            .next()
            .is_some_and(|project| !project.is_empty() && !project.contains('.'))
}

fn known(key: &str) -> bool {
    registry::setting_of(key).is_some() || reach_key(key)
}

/// A key the Flock's settings hold that this Desktop doesn't know comes first, a retired
/// one before any other; then the first live Machine's refusal.
pub fn block(flock: Option<&FlockSettingsSuccess>, machines: &[Reached]) -> Option<Block> {
    let unknown: Vec<&String> = flock
        .map(|f| f.settings.keys().filter(|key| !known(key)).collect())
        .unwrap_or_default();
    if let Some(key) = unknown.iter().find(|key| RETIRED.contains(&key.as_str())) {
        return Some(Block::Retired((*key).clone()));
    }
    if let Some(key) = unknown.first() {
        return Some(Block::Unknown((*key).clone()));
    }
    machines.iter().find_map(|m| match &m.synced {
        Some(Some(reason)) if m.live && reason != PENDING => Some(Block::Refused {
            machine: m.name.clone(),
            reason: reason.clone(),
        }),
        _ => None,
    })
}

fn reported(m: &Reached) -> String {
    let said = match (&m.synced, m.live) {
        (_, false) => "Out of reach",
        (Some(Some(reason)), true) => reason,
        (Some(None), true) => "In sync",
        (None, true) => "Not synced yet",
    };
    format!("{}: {said}", m.name)
}

pub fn remove(app: &mut App, key: String) {
    let Some(core) = app.core.clone() else { return };
    app.pages.settings.sync_trouble = None;
    core.request(
        "removeFlockSetting",
        json!({ "key": key }),
        move |app: &mut App, said: Result<Held, crate::calls::CallError>| {
            let page = &mut app.pages.settings;
            match said {
                Ok(held) => page.removed = Some((key, held)),
                Err(why) => page.sync_trouble = Some(why.0),
            }
        },
    );
}

pub fn undo(app: &mut App) {
    let Some(core) = app.core.clone() else { return };
    let Some((key, held)) = app.pages.settings.removed.take() else {
        return;
    };
    core.request(
        "restoreFlockSetting",
        json!({ "key": key, "setting": held }),
        |app: &mut App, said: Result<String, crate::calls::CallError>| {
            if let Err(why) = said {
                app.pages.settings.sync_trouble = Some(why.0);
            }
        },
    );
}

fn try_now(app: &mut App) {
    let live: Vec<String> = app
        .machines
        .iter()
        .filter(|m| app.is_live(m))
        .map(|m| m.machine.profile.clone())
        .collect();
    for profile in live {
        app.sync_now(&profile);
    }
}

fn small(k: &Kit, said: String, key: &str) -> El {
    text(said.clone())
        .key(key.to_string())
        .role("status")
        .label(said)
        .font(k.ty.text_small)
        .color(k.c.text_muted)
        .wrap()
        .grow(1.0)
        .shrink()
}

/// The panel while something blocks the sync, then the receipt of a removal with its Undo.
pub fn view(app: &App, k: &Kit) -> Option<El> {
    let page = &app.pages.settings;
    let machines = super::reached(app);
    let block = block(page.flock.as_ref(), &machines);
    let mut parts = Vec::new();
    if let Some(block) = &block {
        let said = block.said();
        let mut head = row().w_full().gap(8.0).items_start().child(
            rune::el()
                .mt(2.0)
                .child(glyph(Status::Unstable, 14.0, k))
                .a11y_hidden(),
        );
        head = head.child(
            text(said.clone())
                .key("sync-said")
                .role("status")
                .label(said)
                .font(k.ty.small_medium)
                .color(k.c.text_strong)
                .wrap()
                .grow(1.0)
                .shrink(),
        );
        if let Block::Retired(key) = block {
            let key = key.clone();
            head = head.child(
                Button::new(format!("Remove {key}"))
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .on_press(move |app: &mut App| remove(app, key.clone()))
                    .build(k)
                    .key("sync-fix"),
            );
        }
        let open = page.sync_open;
        let mut fold = Collapsible::new("What the Machines reported", open)
            .ghost()
            .on_toggle(|app: &mut App| {
                let page = &mut app.pages.settings;
                page.sync_open = !page.sync_open;
            });
        if open {
            fold = fold.child(
                col()
                    .w_full()
                    .gap(8.0)
                    .pb(4.0)
                    .child(super::super::common::code(
                        k,
                        machines.iter().map(reported).collect::<Vec<_>>().join("\n"),
                    ))
                    .child(
                        Button::new("Try the sync now")
                            .variant(ButtonVariant::Outline)
                            .control_size(ControlSize::Small)
                            .on_press(try_now)
                            .build(k)
                            .key("sync-try"),
                    ),
            );
        }
        parts.push(
            col()
                .key("sync-panel")
                .role("group")
                .label("Settings sync")
                .w_full()
                .gap(8.0)
                .padding(12.0)
                .radius(k.radius.md)
                .fill(k.c.warning.bg)
                .border(1.0, k.c.warning.border)
                .child(head)
                .child(fold.build(k).key("sync-reported")),
        );
    }
    if let Some((key, _)) = &page.removed {
        parts.push(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(small(k, format!("Removed {key}"), "sync-removed"))
                .child(
                    Button::new("Undo")
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .on_press(undo)
                        .build(k)
                        .key("sync-undo"),
                ),
        );
    }
    if let Some(why) = &page.sync_trouble {
        parts.push(small(k, why.clone(), "sync-trouble").role("alert"));
    }
    (!parts.is_empty()).then(|| col().w_full().gap(8.0).children(parts))
}
