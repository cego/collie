//! The Proposals and Guidance pages, read from every Machine's guidance records at once.
//! Proposals answers the pending ones and keeps the answered ones; Guidance shows the wording
//! the operator approved. Both are an open Project's own, and every Project's otherwise.

use super::common::{Told, Tone, muted, request_id, toasts, toned};
use crate::App;
use collie_desktop_protocol::generated::{
    ActPayload, ActPayloadAction, Confirm, ConfirmTag, Decline, DeclineTag, GuidanceItem,
    GuidanceItemState, GuidanceSuccessItem,
};
use rune::{El, TextEdit, col, el, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, ControlSize, Dialog, Divider, Kit, Spinner,
    TextArea,
};

pub const UPGRADE_SAID: &str = "Can't list its guidance; upgrade this Machine.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Proposals,
    Guidance,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub installation: String,
    pub item: GuidanceItem,
}

/// One Project's entries, under its name.
#[derive(Debug, Clone, PartialEq)]
pub struct Group {
    pub key: String,
    pub title: String,
    pub entries: Vec<Entry>,
}

/// What a page shows, Project by Project: Guidance only the accepted, Proposals the pending
/// before the answered. `scope` is an open Project, as its Machine and id.
pub fn groups(
    machines: &[GuidanceSuccessItem],
    scope: Option<(&str, &str)>,
    kind: Kind,
) -> Vec<Group> {
    let mut groups: Vec<Group> = Vec::new();
    for machine in machines {
        for item in &machine.guidance {
            if scope.is_some_and(|(installation, id)| {
                installation != machine.installation || id != item.project
            }) {
                continue;
            }
            if kind == Kind::Guidance && item.state != GuidanceItemState::Accepted {
                continue;
            }
            let key = format!("{}-{}", machine.installation, item.project);
            let entry = Entry {
                installation: machine.installation.clone(),
                item: item.clone(),
            };
            match groups.iter_mut().find(|group| group.key == key) {
                Some(group) => group.entries.push(entry),
                None => groups.push(Group {
                    key,
                    title: if item.archived {
                        format!("{} (archived)", item.project_name)
                    } else {
                        item.project_name.clone()
                    },
                    entries: vec![entry],
                }),
            }
        }
    }
    for group in &mut groups {
        group
            .entries
            .sort_by_key(|entry| entry.item.state != GuidanceItemState::Pending);
    }
    groups
}

/// Why a Machine lists none, for each that cannot.
pub fn unlisted(machines: &[GuidanceSuccessItem]) -> Vec<String> {
    machines
        .iter()
        .filter_map(|machine| match (&machine.problem, machine.unreachable) {
            (Some(problem), true) => Some(format!(
                "{} is unreachable ({problem}); its guidance is kept there.",
                machine.name
            )),
            (Some(problem), false) => Some(format!("{}: {problem}", machine.name)),
            (None, true) => Some(format!("{} is unreachable.", machine.name)),
            (None, false) => None,
        })
        .collect()
}

/// The operator's own wording for a proposal, accepted in its place.
#[derive(Default)]
pub struct Editing {
    pub installation: String,
    pub id: String,
    pub hash: String,
    pub text: TextEdit,
    pub busy: bool,
    pub refused: Option<String>,
}

#[derive(Default)]
pub struct Guidance {
    pub machines: Vec<GuidanceSuccessItem>,
    pub listed: bool,
    asks: u64,
    pub editing: Option<Editing>,
    pub told: Told,
}

impl Guidance {
    pub fn opened(app: &mut App) {
        app.read_guidance();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Answer {
    Accept,
    Reject,
}

impl App {
    /// Asks each connected Machine's host for its guidance records; an older ask never wins.
    pub fn read_guidance(&mut self) {
        let Some(core) = &self.core else { return };
        let state = &mut self.pages.guidance;
        state.asks += 1;
        let ask = state.asks;
        core.request(
            "guidance",
            (),
            move |app: &mut App, listed: Result<Vec<GuidanceSuccessItem>, _>| {
                let state = &mut app.pages.guidance;
                if state.asks != ask {
                    return;
                }
                match listed {
                    Ok(machines) => {
                        state.machines = machines;
                        state.listed = true;
                    }
                    Err(why) => state.told.say(why.0, false),
                }
            },
        );
    }

    fn answer_guidance(&mut self, installation: &str, action: ActPayloadAction) {
        let Some(core) = &self.core else { return };
        let payload = ActPayload {
            installation: installation.into(),
            action,
            request: Some(Some(request_id())),
            unsent: None,
        };
        core.request(
            "act",
            payload,
            |app: &mut App, said: Result<String, crate::calls::CallError>| {
                let state = &mut app.pages.guidance;
                match (said, state.editing.as_mut()) {
                    (Err(why), Some(editing)) if editing.busy => {
                        editing.busy = false;
                        editing.refused = Some(why.0);
                    }
                    (Err(why), _) => state.told.say(why.0, false),
                    (Ok(said), _) => {
                        state.editing = None;
                        state.told.say(said, true);
                    }
                }
                app.read_guidance();
            },
        );
    }

    fn answer_entry(&mut self, entry: &Entry, answer: Answer) {
        let (proposal, hash) = (entry.item.id.clone(), entry.item.hash.clone());
        let action = match answer {
            Answer::Accept => ActPayloadAction::Confirm(Confirm {
                tag: ConfirmTag::Confirm,
                proposal,
                hash,
                text: None,
            }),
            Answer::Reject => ActPayloadAction::Decline(Decline {
                tag: DeclineTag::Decline,
                proposal,
                hash,
            }),
        };
        self.answer_guidance(&entry.installation, action);
    }

    fn edit_guidance(&mut self, entry: &Entry) {
        self.pages.guidance.editing = Some(Editing {
            installation: entry.installation.clone(),
            id: entry.item.id.clone(),
            hash: entry.item.hash.clone(),
            text: TextEdit::new(entry.item.proposed.clone()),
            ..Editing::default()
        });
    }

    /// Accepts the proposal being edited in the operator's wording.
    pub fn accept_edited(&mut self) {
        let Some(editing) = self.pages.guidance.editing.as_mut() else {
            return;
        };
        let wording = editing.text.text.trim().to_string();
        if editing.busy || wording.is_empty() {
            return;
        }
        editing.busy = true;
        editing.refused = None;
        let installation = editing.installation.clone();
        let action = ActPayloadAction::Confirm(Confirm {
            tag: ConfirmTag::Confirm,
            proposal: editing.id.clone(),
            hash: editing.hash.clone(),
            text: Some(wording),
        });
        self.answer_guidance(&installation, action);
    }
}

fn editing_text(app: &mut App) -> &mut TextEdit {
    &mut app
        .pages
        .guidance
        .editing
        .get_or_insert_with(Editing::default)
        .text
}

fn edit_dialog(state: &Guidance, k: &Kit, layer: &mut Vec<El>) {
    let Some(editing) = &state.editing else {
        return;
    };
    let empty = editing.text.text.trim().is_empty();
    let body = col()
        .key("guidance-edit-form")
        .w_full()
        .px(16.0)
        .pb(16.0)
        .gap(12.0)
        .child(
            TextArea::new(&editing.text)
                .rows(4)
                .label("The guidance, in your words")
                .on_edit(editing_text)
                .build(k)
                .key("guidance-edit-text"),
        )
        .child(muted(
            k,
            "This wording becomes the Project's guidance; the proposal keeps what was proposed.",
        ))
        .children(editing.refused.as_ref().map(|why| {
            toned(k, why.clone(), Tone::Bad)
                .key("guidance-edit-refused")
                .role("alert")
                .label(why.clone())
        }))
        .child(
            row().w_full().child(el().grow(1.0)).child(
                Button::new(if editing.busy {
                    "Accepting…"
                } else {
                    "Accept"
                })
                .variant(ButtonVariant::Contrast)
                .disabled(editing.busy || empty)
                .on_press(|app: &mut App| app.accept_edited())
                .build(k)
                .key("guidance-edit-submit"),
            ),
        );
    Dialog::new("guidance-edit", "Edit and accept")
        .width(520.0)
        .fit()
        .open(true)
        .child(body)
        .on_close(|app: &mut App| app.pages.guidance.editing = None)
        .build(collie_desktop_theme::dialog(k.dark), layer);
}

fn line(k: &Kit, said: String) -> El {
    text(said)
        .font(k.ty.text_small)
        .color(k.c.text_muted)
        .wrap()
        .w_full()
}

fn provenance(item: &GuidanceItem) -> String {
    let mut said = format!("Proposed by {} on {}", item.proposed_by, item.proposed_at);
    if let Some(task) = &item.task {
        said.push_str(&format!(" · From Task {task}"));
    }
    said
}

fn answered(item: &GuidanceItem) -> Option<String> {
    let approver = item.approver.as_ref()?;
    let at = item.answered_at.as_deref().unwrap_or("");
    Some(match item.state {
        GuidanceItemState::Accepted => format!("Approved by {approver} on {at}"),
        _ => format!("Rejected by {approver} on {at}"),
    })
}

fn wording(k: &Kit, said: &str) -> El {
    text(said.to_string())
        .font(k.ty.ui_medium)
        .color(k.c.text_strong)
        .wrap()
        .w_full()
        .selectable(true)
        .selection_color(k.selection())
}

fn button(
    k: &Kit,
    label: &str,
    key: &str,
    entry: &Entry,
    press: impl Fn(&mut App, &Entry) + 'static,
) -> El {
    let pressed = entry.clone();
    Button::new(label)
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .on_press(move |app: &mut App| press(app, &pressed))
        .build(k)
        .key(key.to_string())
        .label(format!("{label}: {}", entry.item.proposed))
}

fn proposal_row(k: &Kit, entry: &Entry) -> El {
    let item = &entry.item;
    let mut head = row().w_full().gap(8.0).center_y();
    head = match item.state {
        GuidanceItemState::Pending => head
            .child(el().grow(1.0))
            .child(button(k, "Accept", "proposal-accept", entry, |app, e| {
                app.answer_entry(e, Answer::Accept)
            }))
            .child(button(
                k,
                "Edit and accept",
                "proposal-edit",
                entry,
                |app, e| app.edit_guidance(e),
            ))
            .child(button(k, "Reject", "proposal-reject", entry, |app, e| {
                app.answer_entry(e, Answer::Reject)
            })),
        GuidanceItemState::Accepted => head.child(
            Badge::new("Accepted")
                .variant(BadgeVariant::Subtle)
                .build(k)
                .key("proposal-state"),
        ),
        GuidanceItemState::Rejected => head.child(
            Badge::new("Rejected")
                .variant(BadgeVariant::Subtle)
                .build(k)
                .key("proposal-state"),
        ),
    };
    let accepted = item.text.as_ref().filter(|text| *text != &item.proposed);
    col()
        .key(format!("proposal-{}", item.id))
        .role("listitem")
        .label(item.proposed.clone())
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(6.0)
        .child(head)
        .child(wording(k, &item.proposed))
        .children(accepted.map(|text| line(k, format!("Accepted as: {text}"))))
        .child(line(k, format!("Why: {}", item.rationale)))
        .child(line(k, provenance(item)))
        .children(answered(item).map(|said| line(k, said)))
}

fn guidance_row(k: &Kit, entry: &Entry) -> El {
    let item = &entry.item;
    let accepted = item.text.clone().unwrap_or_else(|| item.proposed.clone());
    col()
        .key(format!("guidance-{}", item.id))
        .role("listitem")
        .label(accepted.clone())
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(6.0)
        .child(wording(k, &accepted))
        .children(
            (accepted != item.proposed).then(|| line(k, format!("Edited from: {}", item.proposed))),
        )
        .child(line(k, format!("Why: {}", item.rationale)))
        .children(answered(item).map(|said| line(k, said)))
        .child(line(k, provenance(item)))
}

fn group_section(k: &Kit, group: &Group, kind: Kind) -> El {
    let mut body = col()
        .key("list")
        .role("list")
        .label(group.title.clone())
        .w_full()
        .radius(k.radius.lg)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_weak);
    let n = group.entries.len();
    for (i, entry) in group.entries.iter().enumerate() {
        body = body.child(match kind {
            Kind::Proposals => proposal_row(k, entry),
            Kind::Guidance => guidance_row(k, entry),
        });
        if i + 1 < n {
            body = body.child(Divider::horizontal().build(k));
        }
    }
    col()
        .key(format!("guidance-group-{}", group.key))
        .role("group")
        .label(group.title.clone())
        .w_full()
        .gap(8.0)
        .child(
            text(group.title.clone())
                .font(k.ty.ui_medium)
                .color(k.c.text_strong),
        )
        .child(body)
}

pub fn view(app: &App, k: &Kit, layer: &mut Vec<El>, kind: Kind) -> El {
    let state = &app.pages.guidance;
    edit_dialog(state, k, layer);
    toasts(
        app,
        &state.told,
        |app: &mut App| &mut app.pages.guidance.told,
        k,
        layer,
    );
    let scope = app
        .nav
        .scope
        .as_ref()
        .map(|scope| (scope.installation.as_str(), scope.id.as_str()));
    let whose = match app.scoped_project() {
        Some((_, project)) => format!("{}'s", project.name),
        None => "Every Project's".to_string(),
    };
    let (title, about, empty, key) = match kind {
        Kind::Proposals => (
            format!("{whose} proposed guidance"),
            "Accept a proposal as it is, accept it in your own words, or reject it. Only what you accept becomes guidance.",
            "No guidance has been proposed.",
            "proposals",
        ),
        Kind::Guidance => (
            format!("{whose} guidance"),
            "The instructions you approved, in the words you approved, with where each came from.",
            "No guidance has been approved yet.",
            "guidance",
        ),
    };
    let header = row()
        .w_full()
        .gap(16.0)
        .items_start()
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(4.0)
                .child(
                    text(title)
                        .role("heading")
                        .font(k.ty.body_medium)
                        .color(k.c.text_strong),
                )
                .child(muted(k, about)),
        )
        .child(
            Button::new("Refresh")
                .icon(&crate::icons::REFRESH)
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(|app: &mut App| app.read_guidance())
                .build(k)
                .key(format!("{key}-refresh")),
        );
    let mut children = vec![header];
    if !state.listed {
        children.push(
            row()
                .gap(8.0)
                .center_y()
                .child(Spinner::new().size(12.0).build(k))
                .child(muted(k, "Reading each Machine's guidance…")),
        );
    } else {
        children.extend(
            unlisted(&state.machines)
                .into_iter()
                .map(|said| toned(k, said, Tone::Warn)),
        );
        let shown = groups(&state.machines, scope, kind);
        if shown.is_empty() {
            children.push(muted(k, empty).key(format!("{key}-empty")));
        }
        children.extend(shown.iter().map(|group| group_section(k, group, kind)));
    }
    let label = match kind {
        Kind::Proposals => "Proposals",
        Kind::Guidance => "Guidance",
    };
    col()
        .key(format!("{key}-page"))
        .label(label)
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(super::common::page(
            &format!("{key}-scroll"),
            label,
            children,
        ))
}
