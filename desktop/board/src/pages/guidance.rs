//! The Guidance page, read from every Machine's guidance records at once: the proposals waiting
//! for an answer first, then the wording the operator approved. An open Project's own, and every
//! Project's otherwise.

use super::common::{Told, Tone, muted, request_id, toasts, toned};
use crate::App;
use crate::board::model::{self, Scope};
use crate::record::when::when_of;
use collie_desktop_protocol::generated::{
    ActPayload, ActPayloadAction, Confirm, ConfirmTag, Decline, DeclineTag, Guidance as Written,
    GuidanceItem, GuidanceItemState, GuidanceSuccessItem, GuidanceTag,
};
use rune::{El, TextEdit, Tx, col, el, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, Collapsible, Combobox, ComboboxOption,
    ComboboxState, ControlSize, Dialog, Field, Kit, Spinner, TextArea,
};
use std::collections::{HashMap, HashSet};

pub const UPGRADE_SAID: &str = "Can't list its guidance; upgrade this Machine.";

#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub installation: String,
    pub project: String,
    pub item: GuidanceItem,
}

/// Every proposal the page shows, the pending first. `scope` is an open Project, as its
/// Machine and id.
pub fn entries(machines: &[GuidanceSuccessItem], scope: Option<(&str, &str)>) -> Vec<Entry> {
    let mut entries: Vec<Entry> = machines
        .iter()
        .flat_map(|machine| {
            machine
                .guidance
                .iter()
                .filter(move |item| {
                    scope.is_none_or(|(installation, id)| {
                        installation == machine.installation && id == item.project
                    })
                })
                .map(|item| Entry {
                    installation: machine.installation.clone(),
                    project: if item.archived {
                        format!("{} (archived)", item.project_name)
                    } else {
                        item.project_name.clone()
                    },
                    item: item.clone(),
                })
        })
        .collect();
    entries.sort_by_key(|entry| entry.item.state != GuidanceItemState::Pending);
    entries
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
    original: String,
    proposed_by: String,
    show_original: bool,
    pending: Option<String>,
    pub refused: Option<String>,
}

#[derive(Default)]
pub struct Writing {
    pub project: Option<Scope>,
    why: Option<&'static str>,
    pub text: TextEdit,
    changing: bool,
    picker: ComboboxState,
    pending: Option<String>,
    pub refused: Option<String>,
}

#[derive(Default)]
pub struct Guidance {
    pub machines: Vec<GuidanceSuccessItem>,
    pub listed: bool,
    asks: u64,
    /// The one Project shown, when opened from that Project; every Project's otherwise.
    pub project: Option<Scope>,
    pub editing: Option<Editing>,
    pub writing: Option<Writing>,
    pub told: Told,
}

impl Guidance {
    pub fn opened(app: &mut App) {
        app.pages.guidance.project = None;
        app.read_guidance();
    }
}

fn choices(app: &App) -> Vec<(Scope, String)> {
    let machines = model::shown_names(&app.machines);
    let mut all: Vec<(Scope, String)> = app
        .machines
        .iter()
        .flat_map(|shown| {
            shown
                .projects
                .iter()
                .filter(|project| !project.archived)
                .map(|project| {
                    let scope = Scope {
                        installation: shown.machine.installation.clone(),
                        id: project.id.clone(),
                    };
                    (scope, project.name.clone())
                })
        })
        .collect();
    let mut counts: HashMap<String, usize> = HashMap::new();
    for (_, name) in &all {
        *counts.entry(name.clone()).or_default() += 1;
    }
    let mut used = HashSet::new();
    for (scope, label) in &mut all {
        if counts[label.as_str()] > 1 {
            *label = format!("{label} on {}", machines[&scope.installation]);
        }
        while !used.insert(label.clone()) {
            *label = format!("{label} ({})", scope.key());
        }
    }
    all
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

    fn answer_guidance(&mut self, installation: &str, action: ActPayloadAction, request: String) {
        let Some(core) = &self.core else { return };
        let payload = ActPayload {
            installation: installation.into(),
            action,
            request: Some(Some(request.clone())),
            unsent: None,
        };
        core.request(
            "act",
            payload,
            move |app: &mut App, said: Result<String, crate::calls::CallError>| {
                let state = &mut app.pages.guidance;
                let editing = state
                    .editing
                    .as_mut()
                    .filter(|form| form.pending.as_deref() == Some(request.as_str()));
                let writing = state
                    .writing
                    .as_mut()
                    .filter(|form| form.pending.as_deref() == Some(request.as_str()));
                match said {
                    Ok(said) => {
                        if editing.is_some() {
                            state.editing = None;
                        }
                        if writing.is_some() {
                            state.writing = None;
                        }
                        state.told.say(said, true);
                    }
                    Err(why) => {
                        if let Some(editing) = editing {
                            editing.pending = None;
                            editing.refused = Some(why.0);
                        } else if let Some(writing) = writing {
                            writing.pending = None;
                            writing.refused = Some(why.0);
                        } else {
                            state.told.say(why.0, false);
                        }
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
                option: None,
                words: None,
                text: None,
                skip: None,
            }),
            Answer::Reject => ActPayloadAction::Decline(Decline {
                tag: DeclineTag::Decline,
                proposal,
                hash,
            }),
        };
        self.answer_guidance(&entry.installation, action, request_id());
    }

    fn edit_guidance(&mut self, entry: &Entry) {
        self.pages.guidance.editing = Some(Editing {
            installation: entry.installation.clone(),
            id: entry.item.id.clone(),
            hash: entry.item.hash.clone(),
            text: TextEdit::new(entry.item.proposed.clone()),
            original: entry.item.proposed.clone(),
            proposed_by: entry.item.proposed_by.clone(),
            ..Editing::default()
        });
    }

    pub fn accept_edited(&mut self) {
        let Some(editing) = self.pages.guidance.editing.as_mut() else {
            return;
        };
        let wording = editing.text.text.trim().to_string();
        if self.core.is_none() || editing.pending.is_some() || wording.is_empty() {
            return;
        }
        let request = request_id();
        editing.pending = Some(request.clone());
        editing.refused = None;
        let installation = editing.installation.clone();
        let action = ActPayloadAction::Confirm(Confirm {
            tag: ConfirmTag::Confirm,
            proposal: editing.id.clone(),
            hash: editing.hash.clone(),
            option: None,
            words: None,
            text: Some(wording),
            skip: None,
        });
        self.answer_guidance(&installation, action, request);
    }

    pub fn write_guidance(&mut self) {
        let here = self
            .pages
            .guidance
            .project
            .clone()
            .or_else(|| self.nav.scope.clone());
        let (project, why) = match here {
            Some(here) => (Some(here), Some("The Project you are in.")),
            None => (
                choices(self).into_iter().next().map(|(scope, _)| scope),
                Some(
                    "Your first Project. Agents usually propose guidance themselves, already drafted.",
                ),
            ),
        };
        self.pages.guidance.writing = Some(Writing {
            project,
            why,
            ..Writing::default()
        });
    }

    pub fn add_written(&mut self) {
        let Some(writing) = self.pages.guidance.writing.as_mut() else {
            return;
        };
        let text = writing.text.text.trim().to_string();
        let Some(project) = writing.project.clone() else {
            return;
        };
        if self.core.is_none() || writing.pending.is_some() || text.is_empty() {
            return;
        }
        let request = request_id();
        writing.pending = Some(request.clone());
        writing.refused = None;
        let action = ActPayloadAction::Guidance(Written {
            tag: GuidanceTag::Guidance,
            project: project.id,
            text,
        });
        self.answer_guidance(&project.installation, action, request);
    }
}

fn write_form(app: &mut App) -> &mut Writing {
    app.pages
        .guidance
        .writing
        .get_or_insert_with(Writing::default)
}

fn write_dialog(app: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some(writing) = &app.pages.guidance.writing else {
        return;
    };
    let choices = choices(app);
    let options: Vec<_> = choices
        .iter()
        .map(|(scope, label)| ComboboxOption::new(scope.key(), label))
        .collect();
    let selected = writing.project.as_ref().map(Scope::key);
    let current = options
        .iter()
        .find(|option| Some(option.id.as_str()) == selected.as_deref());
    let busy = writing.pending.is_some();
    let mut above = Vec::new();
    let select = Combobox::new(
        "guidance-project-picker",
        &writing.picker,
        &options,
        |app| &mut write_form(app).picker,
    )
    .label("Project")
    .width(488.0)
    .placeholder("Choose a Project")
    .current(selected.as_deref())
    .disabled(busy)
    .on_choose(move |app: &mut App, id: &str, _: &mut Tx| {
        let Some((scope, _)) = choices.iter().find(|(scope, _)| scope.key() == id) else {
            return;
        };
        let writing = write_form(app);
        writing.picker.close();
        writing.why = None;
        writing.project = Some(scope.clone());
    })
    .build(k, &mut above);
    let summary = match current {
        Some(project) => format!("For {}.", project.label),
        None if options.is_empty() => "No Project yet.".to_string(),
        None => "Choose a Project.".to_string(),
    };
    let change = Collapsible::new("Change…", writing.changing)
        .ghost()
        .arrow_always()
        .on_toggle(|app: &mut App| {
            let writing = write_form(app);
            writing.changing = !writing.changing;
            writing.picker.close();
        })
        .child(
            Field::new()
                .label("Project")
                .control(el().key("guidance-write-project").child(select))
                .build(k),
        )
        .build(k)
        .key("guidance-write-change");
    let empty = writing.text.text.trim().is_empty();
    let body = col()
        .key("guidance-write-form")
        .w_full()
        .px(16.0)
        .pb(16.0)
        .gap(12.0)
        .child(
            TextArea::new(&writing.text)
                .rows(4)
                .width(None)
                .label("Guidance")
                .placeholder("One instruction, in plain words.")
                .read_only(busy)
                .on_edit(|app: &mut App| &mut write_form(app).text)
                .build(k)
                .key("guidance-write-text"),
        )
        .child(
            col()
                .key("guidance-write-for")
                .gap(2.0)
                .child(
                    text(summary)
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_strong),
                )
                .children(current.and(writing.why).map(|why| line(k, why.into()))),
        )
        .child(change)
        .child(muted(k, "Agents get exactly what you write here."))
        .children(writing.refused.as_ref().map(|why| {
            toned(k, why.clone(), Tone::Bad)
                .key("guidance-write-refused")
                .role("alert")
                .label(why.clone())
        }))
        .child(
            row().w_full().child(el().grow(1.0)).child(
                Button::new(if busy { "Adding…" } else { "Add" })
                    .variant(ButtonVariant::Contrast)
                    .disabled(busy || empty || current.is_none())
                    .on_press(|app: &mut App| app.add_written())
                    .build(k)
                    .key("guidance-write-submit"),
            ),
        );
    Dialog::new("guidance-write", "Write guidance")
        .description("A standing instruction for every agent that works in a Project.")
        .width(520.0)
        .fit()
        .open(true)
        .child(body)
        .on_close(|app: &mut App| app.pages.guidance.writing = None)
        .build(collie_desktop_theme::dialog(k.dark), layer);
    layer.extend(above);
}

fn edit_form(app: &mut App) -> &mut Editing {
    app.pages
        .guidance
        .editing
        .get_or_insert_with(Editing::default)
}

fn edit_dialog(state: &Guidance, k: &Kit, layer: &mut Vec<El>) {
    let Some(editing) = &state.editing else {
        return;
    };
    let empty = editing.text.text.trim().is_empty();
    let busy = editing.pending.is_some();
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
                .read_only(busy)
                .on_edit(|app: &mut App| &mut edit_form(app).text)
                .build(k)
                .key("guidance-edit-text"),
        )
        .child(
            Collapsible::new(
                format!("What {} proposed", editing.proposed_by),
                editing.show_original,
            )
            .ghost()
            .arrow_always()
            .on_toggle(|app: &mut App| {
                let editing = edit_form(app);
                editing.show_original = !editing.show_original;
            })
            .child(
                col()
                    .w_full()
                    .max_h(160.0)
                    .scroll(rune::ScrollSpec {
                        stick_bottom: false,
                    })
                    .child(wording(k, &editing.original)),
            )
            .build(k)
            .key("guidance-edit-original"),
        )
        .child(muted(k, "Agents get exactly what you write here."))
        .children(editing.refused.as_ref().map(|why| {
            toned(k, why.clone(), Tone::Bad)
                .key("guidance-edit-refused")
                .role("alert")
                .label(why.clone())
        }))
        .child(
            row().w_full().child(el().grow(1.0)).child(
                Button::new(if busy { "Accepting…" } else { "Accept" })
                    .variant(ButtonVariant::Contrast)
                    .disabled(busy || empty)
                    .on_press(|app: &mut App| app.accept_edited())
                    .build(k)
                    .key("guidance-edit-submit"),
            ),
        );
    Dialog::new("guidance-edit", "Accept in your own words")
        .width(520.0)
        .fit()
        .open(true)
        .child(body)
        .on_close(|app: &mut App| app.pages.guidance.editing = None)
        .build(collie_desktop_theme::dialog(k.dark), layer);
}

fn line(k: &Kit, said: String) -> El {
    super::common::muted(k, said)
}

fn proposed(app: &App, item: &GuidanceItem) -> String {
    format!(
        "Proposed by {} on {}",
        item.proposed_by,
        when_of(&item.proposed_at, app.board.now())
    )
}

fn answered(app: &App, item: &GuidanceItem) -> Option<String> {
    let approver = item.approver.as_ref()?;
    let at = item
        .answered_at
        .as_deref()
        .map(|at| when_of(at, app.board.now()))
        .unwrap_or_default();
    Some(match item.state {
        GuidanceItemState::Accepted => format!("Approved by {approver} on {at}"),
        _ => format!("Rejected by {approver} on {at}"),
    })
}

fn task_link(app: &App, k: &Kit, entry: &Entry) -> Option<El> {
    let id = entry.item.task.as_deref()?;
    let task = app
        .machines
        .iter()
        .find(|shown| shown.machine.installation == entry.installation)
        .and_then(|shown| shown.cards.iter().find(|task| task.id == id));
    let Some(task) = task else {
        return Some(line(k, format!("From Task {id}")));
    };
    let key = model::card_key(&entry.installation, id);
    let scope = task
        .project_id
        .as_ref()
        .and_then(Option::as_ref)
        .map(|project| Scope {
            installation: project.installation.clone(),
            id: project.id.clone(),
        });
    Some(
        row()
            .gap(4.0)
            .center_y()
            .child(
                text("From Task")
                    .font(k.ty.text_small)
                    .color(k.c.text_muted),
            )
            .child(
                Button::new(task.name.clone())
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press_tx(move |app: &mut App, tx: &mut Tx| {
                        app.open_scope(scope.clone(), tx);
                        app.click_card(&key, false);
                    })
                    .build(k)
                    .key("proposal-task"),
            ),
    )
}

fn wording(k: &Kit, said: &str) -> El {
    text(said.to_string())
        .font(k.ty.ui_medium)
        .color(k.c.text_strong)
        .wrap()
        .w_full()
        .max_w(super::common::MEASURE)
        .selectable(true)
        .selection_color(k.selection())
}

fn button(
    k: &Kit,
    label: &str,
    key: &str,
    variant: ButtonVariant,
    entry: &Entry,
    press: impl Fn(&mut App, &Entry) + 'static,
) -> El {
    let pressed = entry.clone();
    Button::new(label)
        .variant(variant)
        .control_size(ControlSize::Small)
        .on_press(move |app: &mut App| press(app, &pressed))
        .build(k)
        .key(key.to_string())
        .label(format!("{label}: {}", entry.item.proposed))
}

fn meta(k: &Kit, state: &str, project: Option<&str>, said: String) -> El {
    row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            Badge::new(state)
                .variant(BadgeVariant::Subtle)
                .build(k)
                .key("proposal-state"),
        )
        .children(project.map(|project| {
            text(project.to_string())
                .font(k.ty.text_small_medium)
                .color(k.c.text_base)
        }))
        .child(line(k, said).shrink().min_w(0.0))
}

fn card(k: &Kit, key: String, label: String) -> El {
    col()
        .key(key)
        .role("listitem")
        .label(label)
        .w_full()
        .px(16.0)
        .py(14.0)
        .gap(10.0)
        .radius(k.radius.lg)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_weak)
}

fn proposal_card(app: &App, k: &Kit, entry: &Entry, project: Option<&str>) -> El {
    let item = &entry.item;
    let state = match item.state {
        GuidanceItemState::Pending => "Proposed",
        GuidanceItemState::Accepted => "Accepted",
        GuidanceItemState::Rejected => "Rejected",
    };
    let accepted = item.text.as_ref().filter(|text| *text != &item.proposed);
    let answers = (item.state == GuidanceItemState::Pending).then(|| {
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(button(
                k,
                "Accept as it is",
                "proposal-accept",
                ButtonVariant::Contrast,
                entry,
                |app, e| app.answer_entry(e, Answer::Accept),
            ))
            .child(button(
                k,
                "In my words…",
                "proposal-edit",
                ButtonVariant::Outline,
                entry,
                |app, e| app.edit_guidance(e),
            ))
            .child(button(
                k,
                "Reject",
                "proposal-reject",
                ButtonVariant::Ghost,
                entry,
                |app, e| app.answer_entry(e, Answer::Reject),
            ))
    });
    card(k, format!("proposal-{}", item.id), item.proposed.clone())
        .child(meta(k, state, project, proposed(app, item)))
        .child(wording(k, &item.proposed))
        .child(line(k, format!("Why: {}", item.rationale)))
        .children(task_link(app, k, entry))
        .children(accepted.map(|text| line(k, format!("Accepted as: {text}"))))
        .children(answered(app, item).map(|said| line(k, said)))
        .children(answers)
}

fn guidance_card(app: &App, k: &Kit, entry: &Entry, project: Option<&str>) -> El {
    let item = &entry.item;
    let accepted = item.text.clone().unwrap_or_else(|| item.proposed.clone());
    card(k, format!("guidance-{}", item.id), accepted.clone())
        .child(meta(k, "Guidance", project, proposed(app, item)))
        .child(wording(k, &accepted))
        .children(
            (accepted != item.proposed).then(|| line(k, format!("Edited from: {}", item.proposed))),
        )
        .child(line(k, format!("Why: {}", item.rationale)))
        .children(task_link(app, k, entry))
        .children(answered(app, item).map(|said| line(k, said)))
}

fn section(k: &Kit, key: &str, title: &str, sub: String, cards: Vec<El>) -> El {
    col()
        .key(key.to_string())
        .role("list")
        .label(title.to_string())
        .w_full()
        .gap(10.0)
        .child(
            row()
                .gap(10.0)
                .center_y()
                .child(
                    text(title.to_string())
                        .role("heading")
                        .font(k.ty.body_medium)
                        .color(k.c.text_strong),
                )
                .child(text(sub).font(k.ty.text_small).color(k.c.text_muted)),
        )
        .children(cards)
}

fn empty_state(k: &Kit) -> El {
    col()
        .key("guidance-empty")
        .w_full()
        .padding(36.0)
        .gap(8.0)
        .items_center()
        .radius(k.radius.lg)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_weak)
        .child(rune::icon(&crate::icons::GUIDANCE, 28.0).color(k.c.icon_muted))
        .child(
            text("No guidance yet")
                .role("heading")
                .font(k.ty.body_medium)
                .color(k.c.text_strong),
        )
        .child(
            text(EXPLAINED)
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .wrap()
                .max_w(520.0)
                .align(rune::Align::Center),
        )
}

const EXPLAINED: &str = "Guidance is an instruction you approved for a Project, in the words you approved. Agents propose it when they learn something worth keeping; only you can accept it, reword it or reject it. Accepted guidance is given to every agent that works in the Project.";

pub fn view(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let state = &app.pages.guidance;
    edit_dialog(state, k, layer);
    write_dialog(app, k, layer);
    toasts(
        app,
        &state.told,
        |app: &mut App| &mut app.pages.guidance.told,
        k,
        layer,
    );
    let scope = state
        .project
        .as_ref()
        .map(|scope| (scope.installation.as_str(), scope.id.as_str()));
    let archived = state
        .project
        .as_ref()
        .and_then(|p| app.project_of(p))
        .is_some_and(|(_, project)| project.archived);
    let title = match state.project.as_ref().and_then(|p| app.project_of(p)) {
        Some((_, project)) => format!("{}'s guidance", project.name),
        None => "Guidance".to_string(),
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
                .child(muted(
                    k,
                    "Standing instructions for a Project, in the words you approved. Agents propose them; only you accept, reword or reject.",
                )),
        )
        .children((!archived).then(|| {
            Button::new("Write guidance…")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .on_press(|app: &mut App| app.write_guidance())
                .build(k)
                .key("guidance-write")
        }))
        .child(
            Button::new("Refresh")
                .icon(&crate::icons::REFRESH)
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(|app: &mut App| app.read_guidance())
                .build(k)
                .key("guidance-refresh"),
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
        let shown = entries(&state.machines, scope);
        let project = |entry: &Entry| scope.is_none().then(|| entry.project.clone());
        if shown.is_empty() {
            children.push(empty_state(k));
        } else {
            let waiting = shown
                .iter()
                .filter(|entry| entry.item.state == GuidanceItemState::Pending)
                .count();
            children.push(section(
                k,
                "proposals",
                "Proposed",
                format!("{waiting} waiting for your answer"),
                shown
                    .iter()
                    .map(|entry| proposal_card(app, k, entry, project(entry).as_deref()))
                    .collect(),
            ));
            let approved: Vec<El> = shown
                .iter()
                .filter(|entry| entry.item.state == GuidanceItemState::Accepted)
                .map(|entry| guidance_card(app, k, entry, project(entry).as_deref()))
                .collect();
            children.push(section(
                k,
                "guidance",
                "Approved",
                "given to every agent in the Project".into(),
                if approved.is_empty() {
                    vec![muted(k, "No guidance has been approved yet.").key("guidance-none")]
                } else {
                    approved
                },
            ));
        }
    }
    col()
        .key("guidance-page")
        .label("Guidance")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(super::common::page("guidance-scroll", "Guidance", children))
}
