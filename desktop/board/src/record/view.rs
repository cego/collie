//! The open record as Rune draws it: its header, how current it is, what the last gesture came
//! to, its tabs, and the tab shown.

use super::agents::{agent_tabs, capital, mr_words, ran_on, read_mr_ref};
use super::evidence::{check_groups, plan_progress, proved, sort_evidence};
use super::review::{
    Anchor, Change, Draft, Kind, Recorded, add_draft, edit_draft, kept, plan_anchor, remove_draft,
    spec_anchor,
};
use super::runs::{RunLine, history, later_runs, run_lines, take_over};
use super::tabs::{self, KeyAction, KeyFacts, Landing, SummarySection, Tab, Target};
use super::when::{epoch_ms, now, when_of};
use super::{Form, Item, Record};
use crate::board::cards::{self, CardAction};
use crate::flow::actions::{ActionView, Tone, lane_actions, next_move, step_actions};
use crate::flow::inspector::{self, Part};
use crate::flow::model;
use crate::shell::panes::{Held, Side};
use crate::{App, flow, icons};
use collie_desktop_protocol::generated::{
    Agent, Category, ControlControl, DetailMr, EvidenceItem, Finding, GlyphState, Lane, Node,
    NodeKind, NodeRun, Note, Plan, PlanFileChange, PlanSent, Primary, Review, Ships,
    Side as FindingSide, Task, TaskChangesSuccess, TaskContextSuccessCurrent,
    TaskContextSuccessCurrentTicket, TaskRunsSuccess, Verification, VerificationResult,
};
use collie_desktop_terminal::view::{Link, Tab as Pane, rgb_of, terminal};
use rune::{El, Key, KeyEvent, LiveRegion, ScrollSpec, SurfaceFit, Transition, Tx, col, row, text};
use rune_kit::markdown::Markdown;
use rune_kit::{
    Badge, Button, ButtonVariant, Checkbox, ControlSize, IconButton, IconButtonVariant, Kit, Menu,
    MenuItem, Placement, SegmentedControl, SplitPane, TextArea, TextInput,
};

pub(super) fn scrolled(key: &str, content: El) -> El {
    let scroller = col()
        .key(key.to_string())
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .scroll_anchor()
        .scroll_edge_fade(16.0)
        .child(content);
    collie_desktop_chat::glide::smooth::<App>(scroller, key)
}

pub(super) fn heading(said: &str, k: &Kit) -> El {
    text(said.to_string())
        .font(k.ty.text_small_medium)
        .color(k.c.text_strong)
}

pub(super) fn section(key: &str, said: &str, k: &Kit, body: impl IntoIterator<Item = El>) -> El {
    col()
        .key(key.to_string())
        .role("group")
        .label(said.to_string())
        .gap(8.0)
        .w_full()
        .child(heading(said, k))
        .children(body)
}

fn panel(k: &Kit) -> El {
    col()
        .gap(12.0)
        .padding(16.0)
        .w_full()
        .radius(k.radius.lg)
        .fill(k.c.layer_02)
        .border(1.0, k.c.border_weak)
}

pub(super) fn quiet(said: impl Into<String>, k: &Kit) -> El {
    text(said.into())
        .font(k.ty.text_xsmall)
        .color(k.c.text_muted)
        .wrap()
        .w_full()
}

/// Prose is read at most this wide.
pub(super) const READING_W: f32 = 920.0;

/// Sections one under another, a hairline between each.
pub(super) fn ruled(into: El, sections: impl IntoIterator<Item = El>, k: &Kit) -> El {
    let mut into = into.gap(20.0);
    for (at, one) in sections.into_iter().enumerate() {
        if at > 0 {
            into = into.child(
                rune::el()
                    .h(1.0)
                    .w_full()
                    .fill(k.c.border_weak)
                    .a11y_hidden(),
            );
        }
        into = into.child(one);
    }
    into
}

/// The width of a fact's label, so a list of facts lines up.
const LABEL_W: f32 = 112.0;

pub(crate) fn fact(label: &str, value: impl Into<String>, k: &Kit) -> El {
    row()
        .gap(16.0)
        .w_full()
        .child(
            text(label.to_string())
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted)
                .w(LABEL_W)
                .truncate(),
        )
        .child(
            text(value.into())
                .font(k.ty.text_xsmall)
                .color(k.c.text_base)
                .wrap_anywhere()
                .grow(1.0)
                .min_w(0.0)
                .selectable(true),
        )
}

/// Facts one under another, their labels in one column.
fn facts(rows: impl IntoIterator<Item = El>) -> El {
    col().gap(6.0).w_full().children(rows)
}

/// A track of segments, as rune-kit's SegmentedControl draws one, its segments as wide as
/// their words.
pub(crate) fn segments(k: &Kit) -> El {
    row()
        .min_h(32.0)
        .padding(2.0)
        .gap(2.0)
        .center_y()
        .radius(8.0)
        .fill(k.c.layer_01)
        .box_shadow(rune::Shadow {
            spread: 0.5,
            color: k.c.border_base,
            ..Default::default()
        })
}

pub(crate) fn segment(said: String, chosen: bool, k: &Kit) -> El {
    let seg = row()
        .h(28.0)
        .px(12.0)
        .center()
        .radius(6.0)
        .focusable(true)
        .checked(chosen)
        .focus_selected(chosen)
        .child(
            text(said)
                .font(k.ty.ui)
                .color(if chosen {
                    k.c.text_strong
                } else {
                    k.c.text_muted
                })
                .a11y_hidden(),
        );
    if chosen {
        seg.fill(k.c.bg_base).box_shadow(rune::Shadow {
            spread: 0.5,
            color: k.c.border_strong,
            ..Default::default()
        })
    } else {
        seg.hover(k.c.hover)
    }
}

/// How a Run's status reads: settled, failed, asking or under way.
fn status_tone(status: &str, k: &Kit) -> rune_kit::StateColors {
    let said = status.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| said.contains(w));
    if has(&["fail", "died", "error"]) {
        k.c.danger
    } else if has(&["done", "complete", "succeed", "merged", "landed"]) {
        k.c.success
    } else if has(&[
        "wait", "need", "held", "hold", "pause", "suspend", "park", "ask",
    ]) {
        k.c.warning
    } else if has(&["run", "work", "pending", "start"]) {
        k.c.info
    } else {
        rune_kit::StateColors {
            bg: k.c.layer_03,
            fg: k.c.text_muted,
            border: k.c.border_base,
            icon: k.c.icon_muted,
        }
    }
}

/// A Run's status as a pill: a dot and its word, in its tone.
fn status_pill(status: &str, k: &Kit) -> El {
    let tone = status_tone(status, k);
    let mut word = status.to_string();
    if let Some(first) = word.get_mut(0..1) {
        first.make_ascii_uppercase();
    }
    row()
        .key("record-status")
        .role("status")
        .label(format!("Status: {status}"))
        .h(24.0)
        .px(10.0)
        .gap(6.0)
        .center_y()
        .radius(12.0)
        .fill(tone.bg)
        .border(1.0, tone.border)
        .child(
            rune::el()
                .size(7.0, 7.0)
                .radius(3.5)
                .fill(tone.icon)
                .a11y_hidden(),
        )
        .child(
            text(word)
                .font(k.ty.text_xsmall_medium)
                .color(tone.fg)
                .a11y_hidden(),
        )
}

/// A record's prose, a step smaller than a chat's so it sits under its section's heading.
pub(super) fn markdown(source: &str, k: &Kit) -> El {
    let body = rune::TextStyle {
        line_height: 20.0,
        ..k.ty.text_small
    };
    let heading = |size: f32| rune::TextStyle {
        size,
        weight: 600.0,
        line_height: size + 8.0,
        ..body
    };
    let style = rune_kit::MarkdownStyle::from_kit(k)
        .body_font(body)
        .heading_font(1, heading(16.0))
        .heading_font(2, heading(14.0))
        .heading_font(3, heading(13.0))
        .list(16.0, 4.0);
    Markdown::new(source.to_string())
        .selectable(true)
        .style(style)
        .build(k)
        .w_full()
}

pub(super) fn mono(said: &str, key: &str, k: &Kit) -> El {
    text(said.to_string())
        .key(key.to_string())
        .font(k.ty.mono)
        .color(k.c.text_base)
        .wrap_anywhere()
        .selectable(true)
        .w_full()
}

fn slug(said: &str) -> String {
    said.chars()
        .filter_map(|c| match c {
            c if c.is_ascii_alphanumeric() => Some(c.to_ascii_lowercase()),
            ' ' | '-' | '_' | '.' | '/' | ':' | '\'' => Some('-'),
            _ => None,
        })
        .collect()
}

/// Where a draft is, as the composer and the drafts list say it.
pub fn anchor_said(anchor: &Anchor, many_mrs: bool) -> String {
    match anchor {
        Anchor::Plan {
            file, run: None, ..
        } => format!("On {file}"),
        Anchor::Plan {
            file,
            run: Some(run),
            ..
        } => format!("On {file}, in the plan of Run {run}"),
        Anchor::Spec { file, .. } => format!("On {file}, in the Task spec"),
        Anchor::Diff {
            path,
            first,
            last,
            side,
            of,
            ..
        } => {
            let lines = if first == last {
                format!("line {first}")
            } else {
                format!("lines {first}–{last}")
            };
            let was = if *side == rune_kit::diff::Side::Old {
                ", as it was"
            } else {
                ""
            };
            let change = of
                .as_ref()
                .map(|c| format!(", {} {}", if many_mrs { "on" } else { "in" }, c.said()))
                .unwrap_or_default();
            format!("On {path}, {lines}{was}{change}")
        }
    }
}

/// A draft as the diff draws it under its line, with Edit and Remove; being edited, its words.
pub fn draft_note(app: &App, draft: &Draft, k: &Kit) -> El {
    let editing = app
        .record
        .open
        .as_ref()
        .filter(|r| r.editing.as_deref() == Some(draft.id.as_str()));
    let body = match editing {
        Some(record) => draft_editor(record, &draft.id, k),
        None => text(draft.text.clone())
            .font(k.ty.small)
            .color(k.c.text_base)
            .wrap()
            .grow(1.0)
            .min_w(0.0),
    };
    let (edit, gone) = (draft.id.clone(), draft.id.clone());
    row()
        .key(format!("note-{}", draft.id))
        .gap(8.0)
        .padding(8.0)
        .w_full()
        .items_start()
        .radius(k.radius.sm)
        .fill(k.c.layer_03)
        .on_press(|_: &mut App| {})
        .child(
            text(match draft.kind {
                Kind::Comment => "Draft",
                kind => kind.said(),
            })
            .font(k.ty.small_medium)
            .color(k.c.info.icon),
        )
        .child(
            col()
                .gap(4.0)
                .grow(1.0)
                .min_w(0.0)
                .child(body)
                .children(editing.is_none().then(|| {
                    row()
                        .gap(2.0)
                        .ml(-10.0)
                        .child(
                            Button::new("Edit")
                                .variant(ButtonVariant::Ghost)
                                .on_press(move |app: &mut App| app.edit_draft(&edit))
                                .build(k)
                                .key(format!("note-edit-{}", draft.id)),
                        )
                        .child(
                            Button::new("Remove")
                                .variant(ButtonVariant::Ghost)
                                .on_press(move |app: &mut App| app.remove_draft(&gone))
                                .build(k)
                                .key(format!("note-remove-{}", draft.id)),
                        )
                })),
        )
}

/// A draft's words open to edit: Save, or Escape and Cancel to leave them as they were.
fn draft_editor(record: &Record, id: &str, k: &Kit) -> El {
    col()
        .gap(6.0)
        .w_full()
        .child(
            TextInput::new(&record.comment)
                .width(None)
                .label("Edit the comment")
                .on_edit(|app: &mut App| {
                    &mut app.record.open.as_mut().expect("an open record").comment
                })
                .on_submit(|app: &mut App, _| app.save_draft_edit())
                .on_key(|app: &mut App, ev: &KeyEvent, tx: &mut Tx| app.comment_key(ev, tx))
                .build(k)
                .key(format!("draft-text-{id}")),
        )
        .child(
            row()
                .gap(8.0)
                .child(
                    Button::new("Save")
                        .variant(ButtonVariant::Submit)
                        .on_press(App::save_draft_edit)
                        .build(k)
                        .key(format!("draft-save-{id}")),
                )
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .on_press(App::close_comment)
                        .build(k)
                        .key(format!("draft-cancel-{id}")),
                ),
        )
}

/// The open record, or none while no Run is open.
pub fn view(app: &App, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let record = app.record.open.as_ref()?;
    let tabs = app.record_tabs();
    let shown = app.record_tab();
    let keys = |app: &mut App, ev: &KeyEvent, tx: &mut Tx| {
        if app.comment_key(ev, tx) {
            return true;
        }
        let Key::Text(typed) = &ev.key else {
            return false;
        };
        let tabs = app.record_tabs();
        let shown = app.record_tab();
        let facts = KeyFacts {
            key: typed,
            ctrl_or_meta: ev.mods.cmd || ev.mods.ctrl || ev.mods.logo,
            in_field: false,
            tab: &shown,
        };
        match tabs::key_action(&facts) {
            Some(KeyAction::PreviousTab | KeyAction::NextTab) => {
                let step = if tabs::key_action(&facts) == Some(KeyAction::NextTab) {
                    1
                } else {
                    -1
                };
                match tabs::tab_beside(&tabs, &shown, step) {
                    Some(next) => {
                        app.show_tab(&next);
                        true
                    }
                    None => false,
                }
            }
            Some(KeyAction::NextFile) => {
                app.file_step(1, tx);
                true
            }
            Some(KeyAction::PreviousFile) => {
                app.file_step(-1, tx);
                true
            }
            None => false,
        }
    };
    let body = match shown.as_str() {
        "flow" => flow_tab(app, record, k, layer),
        "plan" => plan_and_chat(app, record, k),
        "review" | "diff" => review_and_test(app, record, &shown, k),
        "evidence" => scrolled("evidence-scroll", evidence_page(app, record, k)),
        "terminal" => terminal_tab(app, record, k, layer),
        _ => scrolled(
            "overview-scroll",
            super::overview::overview_tab(app, record, k),
        ),
    };
    let mut panel = col()
        .key(format!("tabpanel-{shown}"))
        .role("tabpanel")
        .grow(1.0)
        .min_h(0.0)
        .w_full();
    // A pane is shown the frame it is asked for, as Ghostty shows one.
    if shown == "terminal" {
        panel = panel.transition(Transition::none());
    }
    Some(
        col()
            .key("record")
            .role("group")
            .label(if record.run.is_empty() {
                "Task".to_string()
            } else {
                format!("Run {}", record.run)
            })
            // Go to pane opens the record on its pane at once.
            .transition(Transition::none())
            .padding(20.0)
            .pt(16.0)
            .gap(14.0)
            .grow(1.0)
            .min_h(0.0)
            .min_w(0.0)
            .on_layout(|app: &mut App, rect: [f32; 4]| {
                if let Some(record) = &mut app.record.open
                    && (record.width - rect[2]).abs() > 0.5
                {
                    record.width = rect[2];
                }
            })
            .on_key(keys)
            .child(header(app, record, k, layer))
            .children(standing(app, record, k))
            .children(notice(app, k))
            .children(parked(app, record, k))
            .children(archived_note(app, k))
            .child(tab_bar(&tabs, tabs::tab_of(&shown), k))
            .child(panel.child(body)),
    )
}

/// An archived Task's record is read-only; Restore to Done puts it back on the board.
fn archived_note(app: &App, k: &Kit) -> Option<El> {
    let archived = app.record_archived()?;
    let said = app.archived_note(archived);
    let (installation, task) = (archived.installation.clone(), archived.task.clone());
    Some(
        row()
            .key("archived-task-note")
            .role("status")
            .label(said.clone())
            .gap(12.0)
            .padding(12.0)
            .center_y()
            .w_full()
            .radius(k.radius.lg)
            .border(1.0, k.c.border_weak)
            .child(
                text(said)
                    .font(k.ty.text_small)
                    .color(k.c.text_muted)
                    .wrap()
                    .grow(1.0)
                    .min_w(0.0),
            )
            .child(
                Button::new("Restore to Done")
                    .variant(ButtonVariant::Outline)
                    .control_size(rune_kit::ControlSize::Small)
                    .on_press(move |app: &mut App| {
                        app.restore_task(installation.clone(), task.clone())
                    })
                    .build(k)
                    .key("archived-task-restore"),
            ),
    )
}

/// One of the Task page's folds: a labelled row opening `body` in place, left open across tabs.
pub(super) fn fold(
    app: &App,
    k: &Kit,
    key: &str,
    fold: &str,
    label: String,
    body: impl FnOnce() -> El,
) -> El {
    let open = app.fold_open(fold);
    let toggled = fold.to_string();
    col()
        .gap(6.0)
        .w_full()
        .child(crate::board::view::disclosure(
            k,
            key,
            crate::board::view::fold_title(k, &label),
            label,
            open,
            move |app: &mut App| app.toggle_fold(&toggled),
        ))
        .children(open.then(body))
}

/// The Task spec reader is open, where Approve stands in for the header's Hand to Collie.
fn reads_spec(app: &App, record: &Record) -> bool {
    app.record_tab() == "plan"
        && record.spec_file.is_some()
        && super::overview::read_of(record).is_some_and(|read| read.current.is_some())
}

fn plan_and_chat(app: &App, record: &Record, k: &Kit) -> El {
    let chat = Button::new("Chat about this Task")
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .on_press(App::chat_about_task)
        .build(k)
        .key("plan-chat");
    let current = super::overview::read_of(record).and_then(|read| read.current.as_ref());
    let reading = current.filter(|_| record.spec_file.is_some());
    let run_plan = (reading.is_none() && record.detail().is_some_and(|d| d.plan.is_some()))
        .then(|| plan_tab(app, record, k));
    let wide = reading.is_some() || run_plan.is_some();
    let plan = match reading {
        Some(current) => reader(app, record, Read::Spec(current), k),
        None => super::plan::panel(app, record, run_plan, k),
    };
    if app.step_pane().is_none() {
        let refused = record.chat_refused.as_ref().map(|(why, _)| {
            row()
                .key("plan-chat-refused")
                .role("alert")
                .label(why.clone())
                .gap(8.0)
                .center_y()
                .padding(8.0)
                .w_full()
                .radius(k.radius.sm)
                .fill(k.c.layer_02)
                .child(
                    text(why.clone())
                        .font(k.ty.small)
                        .color(k.c.danger.icon)
                        .wrap()
                        .grow(1.0)
                        .min_w(0.0),
                )
                .child(
                    Button::new("Try again")
                        .variant(ButtonVariant::Outline)
                        .on_press(App::retry_planning_chat)
                        .build(k)
                        .key("plan-chat-again"),
                )
        });
        return col()
            .gap(12.0)
            .grow(1.0)
            .min_h(0.0)
            .w_full()
            .children(refused)
            .child(row().w_full().child(chat))
            .child(plan);
    }
    row()
        .gap(16.0)
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(
            col()
                .key("plan-chat-pane")
                .grow(1.0)
                .min_h(0.0)
                .w(0.0)
                .h_full()
                .child(step_terminal(app, record, k)),
        )
        .child(match wide {
            true => col().grow(1.0).w(0.0).min_h(0.0).h_full().child(plan),
            false => col().w(360.0).min_h(0.0).h_full().child(plan),
        })
}

/// The narrowest record that keeps the diff and its drafts readable beside the rail.
const RAIL_BESIDE_W: f32 = 1400.0;

fn review_and_test(app: &App, record: &Record, shown: &str, k: &Kit) -> El {
    let facts = app.tab_facts().unwrap_or_default();
    let both = (facts.review_text || facts.findings || facts.target) && facts.diff;
    let part = |said: &'static str, view: &'static str| {
        segment(said.into(), shown == view, k)
            .on_press_tx(move |app: &mut App, tx| app.show_tab_tx(view, tx))
            .key(format!("review-{view}"))
            .role("tab")
            .label(said)
    };
    let switch = both.then(|| {
        segments(k)
            .key("review-switch")
            .role("tablist")
            .label("Review & test")
            .focus_group()
            .child(part("Review", "review"))
            .child(part("Diff", "diff"))
    });
    let narrow = record.width > 0.0 && record.width < RAIL_BESIDE_W;
    let rail = workspace_rail(app, record, k);
    let actions = workspace_actions(app, record, k);
    let diff = (shown == "diff").then(|| with_drafts(app, record, super::diff::view(app, k), k));
    if narrow && let Some(rail) = rail {
        // The diff scrolls on its own, so it is given the whole view once the rail scrolls off.
        let body = match diff {
            Some(diff) => col()
                .w_full()
                .h(if record.review_height > 0.0 {
                    record.review_height
                } else {
                    600.0
                })
                .child(diff),
            None => review_tab(record, k),
        };
        let stacked = col()
            .gap(16.0)
            .w_full()
            .child(rail)
            .children(switch)
            .child(body);
        return col()
            .gap(12.0)
            .grow(1.0)
            .min_h(0.0)
            .w_full()
            .child(
                col()
                    .grow(1.0)
                    .min_h(0.0)
                    .w_full()
                    .on_layout(|app: &mut App, rect: [f32; 4]| {
                        if let Some(record) = &mut app.record.open
                            && (record.review_height - rect[3]).abs() > 0.5
                        {
                            record.review_height = rect[3];
                        }
                    })
                    .child(scrolled("review-scroll", stacked)),
            )
            .children(actions);
    }
    let body = diff.unwrap_or_else(|| scrolled("review-scroll", review_tab(record, k)));
    let main = col()
        .gap(10.0)
        .grow(1.0)
        .min_h(0.0)
        .min_w(0.0)
        .w_full()
        .children(switch)
        .child(body);
    let parts = match rail {
        None => main,
        Some(rail) => row()
            .gap(16.0)
            .grow(1.0)
            .min_h(0.0)
            .w_full()
            .child(
                col()
                    .w(340.0)
                    .min_h(0.0)
                    .child(scrolled("review-rail", rail)),
            )
            .child(main),
    };
    col()
        .gap(12.0)
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(parts)
        .children(actions)
}

/// What says whether the Task is ready to ship: the gate, the criteria and the Checks not proved.
fn workspace_rail(app: &App, record: &Record, k: &Kit) -> Option<El> {
    let parts: Vec<El> = [
        gate_summary(record, k),
        criteria_checklist(app, record, k),
        record
            .detail()
            .and_then(|d| unproved_checks(app, record, &d.verifications, k)),
    ]
    .into_iter()
    .flatten()
    .collect();
    (!parts.is_empty()).then(|| col().key("review-rail").gap(16.0).w_full().children(parts))
}

fn gate_summary(record: &Record, k: &Kit) -> Option<El> {
    let line = |key: &str, said: String| {
        text(said.clone())
            .key(key.to_string())
            .label(said)
            .font(k.ty.ui)
            .color(k.c.text_base)
            .wrap()
            .w_full()
    };
    let detail = record.detail();
    let pipeline = match detail.and_then(|d| d.mr.as_ref()) {
        Some(DetailMr::Details(mr)) => {
            let reference = super::agents::MrRef {
                project: mr.project.clone(),
                iid: mr.iid.clone(),
            };
            let words =
                read_mr_ref(&mr.url).map_or_else(|| mr_words(&reference), |found| mr_words(&found));
            Some(line(
                "gate-pipeline",
                format!(
                    "{} {} on {}{}",
                    capital(words.checks),
                    mr.pipeline,
                    words.sign,
                    mr.iid
                ),
            ))
        }
        _ => None,
    };
    let checks = detail.and_then(|d| {
        let groups = check_groups(&d.verifications);
        (!groups.is_empty()).then(|| {
            let proved = groups.iter().filter(|g| proved(g[0])).count();
            line(
                "gate-checks",
                format!("{proved} of {} Checks proved, by Collie", groups.len()),
            )
        })
    });
    let review = match &record.changes {
        Some(Ok(Some(changes))) => changes
            .reviews
            .iter()
            .rfind(|r| r.synthesis)
            .or(changes.reviews.last())
            .map(|r| {
                line(
                    "gate-review",
                    format!(
                        "Review: {}, {} findings, {} open · {} Run {}",
                        r.verdict.as_deref().unwrap_or("no verdict"),
                        r.findings,
                        r.open,
                        capital(&r.workflow),
                        r.run
                    ),
                )
            }),
        _ => None,
    };
    let stage = match &record.runs {
        Some(Ok(Some(runs))) => super::review::newest_stage(&runs.runs).map(|(run, link)| {
            let said = format!("Staged on {}", link.title);
            let state = format!("{} Run {}: {}", capital(&run.workflow), run.run, run.state);
            let place = match link.url.clone() {
                Some(url) => text(format!("{said} · open"))
                    .key("gate-stage-open")
                    .role("button")
                    .focusable(true)
                    .focus_ring(2.0, 0.0, k.c.border_focus)
                    .radius(4.0)
                    .hover(k.c.hover)
                    .font(k.ty.ui)
                    .color(k.c.text_base)
                    .on_press(move |app: &mut App| app.open_link_in_record(url.clone())),
                None => line("gate-stage-at", said.clone()),
            };
            row()
                .key("gate-stage")
                .role("group")
                .label(format!("{said}, {state}"))
                .gap(8.0)
                .center_y()
                .w_full()
                .child(place)
                .child(quiet(state, k))
        }),
        _ => None,
    };
    let lines: Vec<El> = [pipeline, checks, review, stage]
        .into_iter()
        .flatten()
        .collect();
    (!lines.is_empty()).then(|| section("review-gate", "Gate", k, lines))
}

fn criteria_checklist(app: &App, record: &Record, k: &Kit) -> Option<El> {
    let Some(Ok(Some(context))) = &record.context else {
        return None;
    };
    let criteria = context.criteria.as_deref().filter(|c| !c.is_empty())?;
    let checked = criteria.len() - super::review::unticked(criteria).len();
    let (now, offset) = (app.board.now(), app.offset() as i64);
    let rows = criteria.iter().enumerate().map(|(at, criterion)| {
        let said =
            super::review::tick_said(criterion, |iso| super::when::when_at(iso, now, |_| offset));
        col()
            .gap(2.0)
            .w_full()
            .child(
                Checkbox::new(super::review::human_ticked(criterion))
                    .label(criterion.criterion.clone())
                    .disabled(app.record_archived().is_some())
                    .on_toggle(move |app: &mut App| app.tick_criterion(at))
                    .build(k)
                    .key(format!("criterion-{at}")),
            )
            .children(said.map(|said| quiet(said, k).key(format!("criterion-tick-{at}"))))
    });
    Some(section(
        "review-criteria",
        &format!(
            "Acceptance criteria · {checked} of {} checked",
            criteria.len()
        ),
        k,
        rows.collect::<Vec<_>>(),
    ))
}

/// Send back, and Stage and Release where the Run offers them.
fn workspace_actions(app: &App, record: &Record, k: &Kit) -> Option<El> {
    if app.record_archived().is_some() {
        return None;
    }
    let form = match &record.form {
        Some(Form::Offer { change: None, .. }) => form_view(app, record, k),
        _ => None,
    };
    let send_back = match &record.send_back {
        Some(form) if app.record.drafts_of(record).is_empty() => Some(send_back_form(app, form, k)),
        _ => None,
    };
    let offer = |id: &str, said: String, key: &str, variant: ButtonVariant| {
        let id = id.to_string();
        Button::new(said)
            .variant(variant)
            .on_press(move |app: &mut App| app.take_offer(id.clone()))
            .build(k)
            .key(key.to_string())
    };
    let stage = record
        .offers
        .iter()
        .find(|o| o.workflow == "stage" && o.unavailable.is_none())
        .map(|o| {
            offer(
                &o.id,
                o.title.clone(),
                "review-stage",
                ButtonVariant::Outline,
            )
        });
    let release = record
        .offers
        .iter()
        .find(|o| o.ships == Some(Ships::Release) && o.unavailable.is_none())
        .map(|o| {
            offer(
                &o.id,
                format!("{}…", o.title),
                "review-release",
                ButtonVariant::Submit,
            )
        });
    let back = record.follows_up.then(|| {
        Button::new("Send back…")
            .variant(ButtonVariant::Outline)
            .on_press_tx(|app: &mut App, tx| {
                app.open_send_back();
                tx.scroll_into_view("send-back-form");
                tx.focus_when_shown("send-back-note", true);
            })
            .build(k)
            .key("review-send-back")
    });
    let bar = [back, stage, release]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    let bar = (!bar.is_empty()).then(|| {
        row()
            .key("review-actions")
            .role("toolbar")
            .label("Ship")
            .gap(8.0)
            .center_y()
            .w_full()
            .children(bar)
    });
    let parts: Vec<El> = [form, send_back, bar].into_iter().flatten().collect();
    (!parts.is_empty()).then(|| col().gap(12.0).w_full().children(parts))
}

fn evidence_page(app: &App, record: &Record, k: &Kit) -> El {
    col()
        .key("evidence-page")
        .gap(16.0)
        .w_full()
        .child(evidence_tab(app, record, k))
        .child(fold(
            app,
            k,
            "fold-artefacts",
            "artefacts",
            "Artefacts".into(),
            || super::artefacts::view(record, k),
        ))
        .child(fold(app, k, "fold-log", "log", "Log".into(), || {
            col().h(420.0).w_full().child(log_tab(record, k))
        }))
}

fn task_meta(app: &App, record: &Record, task: &Task, k: &Kit) -> El {
    let said = |words: String| {
        text(words)
            .font(k.ty.text_xsmall)
            .color(k.c.text_muted)
            .truncate()
    };
    let dot = || {
        text("·")
            .font(k.ty.text_xsmall)
            .color(k.c.text_faint)
            .a11y_hidden()
    };
    let project = task
        .project_id
        .as_ref()
        .and_then(Option::as_ref)
        .and_then(|id| crate::pages::archived::project_name(app, id))
        .unwrap_or_else(|| "Unsorted".into());
    let remote = (app.local_installation() != Some(record.installation.as_str()))
        .then(|| format!("on {}", record.machine));
    let flow = app.record_tabs().iter().any(|tab| tab.value == "flow");
    let runs = (!task.runs.is_empty()).then(|| {
        let at = task
            .runs
            .iter()
            .position(|run| *run == record.run)
            .map_or(task.runs.len(), |at| at + 1);
        let words = match task.runs.len() {
            1 => "Run 1".to_string(),
            all => format!("Run {at} of {all}"),
        };
        if !flow {
            return said(words).key("record-runs");
        }
        row()
            .key("record-runs")
            .role("button")
            .label(words.clone())
            .focusable(true)
            .focus_ring(2.0, 0.0, k.c.border_focus)
            .radius(4.0)
            .hover(k.c.hover)
            .help("Every Run of this Task is in the Flow")
            .on_press(|app: &mut App| app.show_tab("flow"))
            .child(
                text(words)
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_base)
                    .a11y_hidden(),
            )
    });
    let mut meta = row()
        .key("record-meta")
        .gap(6.0)
        .flex_wrap()
        .center_y()
        .min_w(0.0)
        .child(said(crate::board::model::column_of(task).label().into()).key("record-phase"))
        .child(dot())
        .child(said(project).key("record-project"));
    if let Some(remote) = remote {
        meta = meta.child(dot()).child(said(remote).key("record-machine"));
    }
    if let Some(runs) = runs {
        meta = meta.child(dot()).child(runs);
    }
    meta
}

/// The primary action, Steer… and the card's menu, for a Task the board still lists.
fn task_actions(app: &App, record: &Record, k: &Kit, layer: &mut Vec<El>) -> (Vec<El>, Option<El>) {
    let Some(placed) = app
        .task_of_record()
        .filter(|_| app.record_archived().is_none())
        .and_then(|task| app.placed_at(&record.machine, &task.id))
    else {
        return (Vec::new(), None);
    };
    let task = placed.task;
    let live = placed.as_of.is_none();
    let mut actions = Vec::new();
    if let Some(handed) = crate::board::hand_over::handed(task) {
        actions.push(
            text(handed.clone())
                .key("record-handed")
                .label(handed)
                .font(k.ty.small)
                .color(k.c.text_muted),
        );
    }
    if let Some((action, label)) = app
        .primary_of(placed.installation, task)
        .filter(|action| *action != CardAction::HandToCollie || !reads_spec(app, record))
        .and_then(|a| crate::board::view::label_of(&a, true).map(|l| (a, l)))
    {
        let key = placed.key.clone();
        let unavailable =
            matches!(&action, CardAction::Offer(offer) if offer.unavailable.is_some());
        actions.push(
            Button::new(label)
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Small)
                .disabled(!live || unavailable)
                .on_press(move |app: &mut App| app.do_action(&key, &action))
                .build(k)
                .key("record-primary"),
        );
    }
    let planning = crate::board::model::column_of(task) == crate::board::model::Column::Planning;
    if !planning && !crate::board::model::is_settled(&task.state) {
        let key = placed.key.clone();
        actions.push(
            Button::new("Steer…")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .disabled(!live)
                .on_press(move |app: &mut App| app.do_action(&key, &CardAction::Steer))
                .build(k)
                .key("record-steer"),
        );
    }
    let menu_key = format!("record {}", placed.key);
    let menu = crate::board::view::card_menu(app, k, &placed, "record", menu_key, layer);
    (actions, Some(menu))
}

fn header(app: &App, record: &Record, k: &Kit, layer: &mut Vec<El>) -> El {
    let detail = record.detail();
    let task = app.task_of_record();
    let title = task
        .map(|t| t.name.clone())
        .or_else(|| detail.map(|d| d.title.clone()))
        .unwrap_or_else(|| record.run.clone());
    let workflow = detail
        .map(|d| d.title.clone())
        .filter(|workflow| *workflow != title);
    let started_by = detail
        .and_then(|d| d.requested_by.clone().flatten())
        .map(|by| {
            format!(
                "Started by {} of {} on {}",
                by.agent, by.run, by.machine.name
            )
        });
    let back = IconButton::new(&icons::BACK)
        .label(if app.record.trail.is_empty() {
            "Back to the board"
        } else {
            "Back to the record before"
        })
        .on_press_tx(|app: &mut App, tx| app.go_back(tx))
        .build(k)
        .key("back");
    let status = match task {
        Some(task) => Some(crate::board::view::state_chip(k, task, "record")),
        None => detail.map(|d| status_pill(&d.status, k)),
    };
    let has_workflow = workflow.is_some();
    let dot = || {
        text("·")
            .font(k.ty.text_xsmall)
            .color(k.c.text_faint)
            .a11y_hidden()
    };
    let run_said = (!record.run.is_empty()).then(|| {
        text(record.run.clone())
            .key("record-run")
            .font(k.ty.mono)
            .color(k.c.text_muted)
            .selectable(true)
    });
    let meta = match task {
        Some(task) => task_meta(app, record, task, k),
        None => row()
            .key("record-meta")
            .gap(6.0)
            .center_y()
            .min_w(0.0)
            .children(workflow.map(|w| {
                text(w)
                    .font(k.ty.text_xsmall_medium)
                    .color(k.c.text_muted)
                    .truncate()
            }))
            .children(has_workflow.then(dot))
            .children(run_said.map(|said| row().gap(6.0).center_y().child(said).child(dot())))
            .child(
                row()
                    .gap(4.0)
                    .center_y()
                    .child(rune::icon(&icons::MACHINE, 12.0).color(k.c.icon_muted))
                    .child(
                        text(record.machine.clone())
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_muted),
                    ),
            ),
    };
    let (actions, menu) = task_actions(app, record, k, layer);
    row()
        .key("record-header")
        .gap(12.0)
        .center_y()
        .w_full()
        .child(back)
        .child(
            col()
                .gap(3.0)
                .grow(1.0)
                .min_w(0.0)
                .child(
                    row().gap(8.0).center_y().min_w(0.0).children(status).child(
                        text(title)
                            .key("record-title")
                            .role("heading")
                            .font(rune::TextStyle {
                                size: 17.0,
                                line_height: 24.0,
                                ..k.ty.body_medium
                            })
                            .color(k.c.text_strong)
                            .truncate()
                            .shrink(),
                    ),
                )
                .child(meta)
                .children(started_by.map(|said| {
                    text(said)
                        .key("requested-by")
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_muted)
                })),
        )
        .children(actions)
        .child(
            Button::new("Details")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(App::open_record_details)
                .build(k)
                .key("record-details"),
        )
        .children(menu)
}

/// What a record the host sent without its details says, as `RunRecord.vue` does.
const NOT_THERE: &str = "This Run's details are not on its Machine.";

/// `reading` while the record is still coming; once it came without its details, that.
fn unread(record: &Record, reading: &str, k: &Kit) -> El {
    if record.kept.is_some() && record.detail().is_none() {
        quiet(NOT_THERE, k).key("record-not-there")
    } else {
        quiet(reading.to_string(), k)
    }
}

fn parked(app: &App, record: &Record, k: &Kit) -> Option<El> {
    let detail = record.detail()?;
    let park = detail.park.as_ref().and_then(Option::as_ref);
    let recovery = super::tabs::recovery_of(park, detail.recovery.as_deref(), 20);
    let history = |lines: Vec<String>| {
        col()
            .gap(4.0)
            .w_full()
            .child(
                text("Recovery")
                    .role("heading")
                    .font(k.ty.small_medium)
                    .color(k.c.text_base),
            )
            .child(crate::board::view::recovery_list(
                k,
                "record-recovery".into(),
                lines,
            ))
    };
    let Some(park) = park else {
        return (!recovery.history.is_empty()).then(|| history(recovery.history));
    };
    let tried: Vec<String> = park
        .healing
        .iter()
        .map(|heal| format!("A Heal is under way: {heal}"))
        .chain(
            park.history
                .clone()
                .unwrap_or_else(|| recovery.history.clone()),
        )
        .collect();
    let tried = col()
        .key("park-tried")
        .role("group")
        .label("Already tried")
        .gap(4.0)
        .w_full()
        .child(
            text("Already tried")
                .role("heading")
                .font(k.ty.small_medium)
                .color(k.c.text_base),
        )
        .child(if tried.is_empty() {
            quiet("Nothing yet: Collie has not tried anything on its own.", k)
        } else {
            crate::board::view::recovery_list(k, "park-tried-list".into(), tried)
        });
    let task = app.task_of_record().filter(|task| task.run == record.run);
    let step = cards::step_left(park, task);
    let step = task
        .zip(crate::board::view::label_of(&step, true))
        .map(|(task, label)| {
            let card = crate::board::model::card_key(&record.installation, &task.id);
            Button::new(label)
                .variant(ButtonVariant::Submit)
                .on_press(move |app: &mut App| app.do_action(&card, &step))
                .build(k)
                .key("park-step")
        });
    let recorded = fold(
        app,
        k,
        "park-recorded",
        "recorded",
        "What Collie recorded".into(),
        || {
            let cause = recovery.park.clone().unwrap_or_default();
            col()
                .gap(8.0)
                .w_full()
                .child(
                    text(cause.clone())
                        .key("record-park")
                        .label(cause)
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .selectable(true)
                        .wrap()
                        .w_full(),
                )
                .children((!recovery.history.is_empty()).then(|| history(recovery.history)))
        },
    );
    Some(
        col()
            .key("park")
            .role("group")
            .label("Parked")
            .gap(10.0)
            .padding(14.0)
            .w_full()
            .radius(k.radius.md)
            .fill(k.c.warning.bg)
            .border(1.0, k.c.warning.border)
            .child(
                row()
                    .gap(8.0)
                    .center_y()
                    .child(crate::status::glyph(crate::status::Status::Parked, 14.0, k))
                    .child(
                        text(super::tabs::park_title(park))
                            .role("heading")
                            .font(k.ty.text_small_medium)
                            .color(k.c.text_strong),
                    ),
            )
            .child(tried)
            .children(step.map(|step| row().child(step)))
            .child(recorded),
    )
}

/// Whether the record is current: still reading, no longer coming, or from a Machine out of
/// reach.
fn standing(app: &App, record: &Record, k: &Kit) -> Option<El> {
    let said = if record.run.is_empty() {
        return None;
    } else if let Some(why) = &record.ended {
        format!("The record stopped coming: {why}")
    } else if record.kept.is_none() {
        "Reading the record…".into()
    } else if record.detail().is_none() {
        NOT_THERE.into()
    } else if !app.record_live() {
        let as_of = record
            .kept
            .as_ref()
            .and_then(|kept| kept.as_of)
            .or_else(|| app.record_seen());
        let away = format!("Not current: {} is out of reach", record.machine);
        match as_of {
            Some(ms) => format!(
                "{away}; showing what it last said, as of {}",
                when_of(&iso_of(ms), now())
            ),
            None => format!("{away}."),
        }
    } else {
        return None;
    };
    let alert = record.ended.is_some();
    Some(
        text(said)
            .key("record-standing")
            .role(if alert { "alert" } else { "status" })
            .font(k.ty.small)
            .color(if alert {
                k.c.danger.icon
            } else {
                k.c.text_muted
            }),
    )
}

/// An instant in milliseconds as ISO 8601, for `when_of`.
fn iso_of(ms: f64) -> String {
    let seconds = (ms / 1000.0).floor() as i64;
    let days = seconds.div_euclid(86_400);
    let of_day = seconds.rem_euclid(86_400);
    let (y, m, d) = {
        let z = days + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let day = doy - (153 * mp + 2) / 5 + 1;
        let month = if mp < 10 { mp + 3 } else { mp - 9 };
        (
            if month <= 2 {
                yoe + era * 400 + 1
            } else {
                yoe + era * 400
            },
            month,
            day,
        )
    };
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        of_day / 3600,
        of_day % 3600 / 60,
        of_day % 60
    )
}

fn notice(app: &App, k: &Kit) -> Option<El> {
    if app.record.sending || app.sending_to_task_chat() {
        return Some(
            text("Sending…")
                .key("record-notice")
                .role("status")
                .font(k.ty.small)
                .color(k.c.text_muted),
        );
    }
    let notice = app.record.notice.as_ref()?;
    let again = notice.again.clone().map(|sent| {
        Button::new("Try again")
            .variant(ButtonVariant::Outline)
            .on_press(move |app: &mut App| app.act_again(sent.clone()))
            .build(k)
            .key("notice-again")
    });
    let dismiss = IconButton::new(&icons::CLOSE)
        .label("Dismiss")
        .on_press(|app: &mut App| app.record.notice = None)
        .build(k)
        .key("notice-dismiss");
    Some(
        row()
            .key("record-notice")
            .role(if notice.failed { "alert" } else { "status" })
            .label(notice.said.clone())
            .gap(8.0)
            .center_y()
            .padding(8.0)
            .w_full()
            .radius(k.radius.sm)
            .fill(k.c.layer_02)
            .child(
                text(notice.said.clone())
                    .font(k.ty.small)
                    .color(if notice.failed {
                        k.c.danger.icon
                    } else {
                        k.c.text_base
                    })
                    .wrap()
                    .grow(1.0)
                    .min_w(0.0),
            )
            .children(again)
            .child(dismiss),
    )
}

fn tab_bar(tabs: &[Tab], shown: &str, k: &Kit) -> El {
    let tabs = tabs.iter().map(|tab| {
        let chosen = tab.value == shown;
        let value = tab.value.clone();
        let label = if tab.loading {
            format!("{} …", tab.label)
        } else {
            tab.label.clone()
        };
        segment(label, chosen, k)
            .on_press_tx(move |app: &mut App, tx| app.show_tab_tx(&value, tx))
            .key(format!("tab-{}", tab.value))
            .role("tab")
            .label(if tab.loading {
                format!("{}, still coming", tab.label)
            } else {
                tab.label.clone()
            })
    });
    row().w_full().child(
        segments(k)
            .key("record-tabs")
            .role("tablist")
            .label("Record")
            .focus_group()
            .flex_wrap()
            .shrink()
            .min_w(0.0)
            .children(tabs),
    )
}

fn action_button(action: &ActionView, key: String, k: &Kit) -> El {
    let effect = action.effect.clone();
    let variant = match action.tone {
        Tone::Neutral => ButtonVariant::Outline,
        Tone::Warning => ButtonVariant::Warning,
        Tone::Error => ButtonVariant::Danger,
    };
    let button = Button::new(action.label.clone())
        .variant(variant)
        .on_press(move |app: &mut App| app.run_effect(effect.clone()))
        .build(k)
        .key(key);
    match &action.caption {
        Some(caption) => col().gap(4.0).child(button).child(
            text(caption.clone())
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted),
        ),
        None => button,
    }
}

/// The map is this wide or wider: the Step's details sit beside its work.
const SIDE_BY_SIDE: f32 = 520.0;
/// The Step's details column, beside its work.
const CONTEXT_W: f32 = 320.0;

fn flow_tab(app: &App, record: &Record, k: &Kit, layer: &mut Vec<El>) -> El {
    let Some(map) = &app.flow else {
        return quiet("This Run has no Flow.", k);
    };
    let graph = model::graph(&map.flow, &record.run);
    let filtered = model::filtered(&graph, record.flow_filter);
    let rollup = model::rollup(&graph);
    let attention = model::attention(&graph);
    let target = app.flow_target();
    let bar = flow_bar(app, record, map, rollup, k, layer);
    let strip = (!attention.is_empty()).then(|| flow_attention(&attention, k));
    let history_el = flow_history(app, record, map, k, layer);
    let now = app.board.now();
    let graph_el = flow_graph(app, map, &filtered, target.as_ref(), history_el, now, k);
    let keys = move |app: &mut App, ev: &KeyEvent, _: &mut Tx| {
        if ev.mods != rune::Mods::default() {
            return false;
        }
        let press = {
            let (Some(map), Some(record)) = (app.flow.as_ref(), app.record.open.as_ref()) else {
                return false;
            };
            let graph = model::filtered(&model::graph(&map.flow, &record.run), record.flow_filter);
            model::pressed(&graph, app.flow_target().as_ref(), &ev.key, false)
        };
        match press {
            Some(model::Press::Go(target)) => {
                app.select(target);
                true
            }
            Some(model::Press::View(at)) => {
                let part = app.target_parts().get(at).map(|part| part.value);
                match part {
                    Some(part) => {
                        app.choose_part(part);
                        true
                    }
                    None => false,
                }
            }
            None => false,
        }
    };
    let wide =
        app.nav.window.is_none_or(|w| w >= 900.0) && (record.width <= 0.0 || record.width >= 760.0);
    let content_width = (record.width - 40.0).max(0.0);
    let inspector_width = if wide {
        content_width * (1.0 - record.flow_split)
    } else {
        content_width
    };
    let inspector = inspector_view(app, record, inspector_width, k);
    let form = form_view(app, record, k);
    let body = if let Some(second) = inspector {
        let pane = if wide {
            SplitPane::horizontal(record.flow_split, graph_el, second)
                .key("flow-split")
                .label("Resize Execution Graph and Inspector")
                .min_sizes(240.0, 260.0)
                .on_change(|app: &mut App, ratio| app.flow_split_set(ratio))
        } else {
            SplitPane::vertical(record.flow_split_stacked, graph_el, second)
                .key("flow-split")
                .label("Resize Execution Graph and Inspector")
                .min_sizes(140.0, 140.0)
                .on_change(|app: &mut App, ratio| app.flow_split_stacked_set(ratio))
        };
        pane.tab_stop(true).build(k)
    } else {
        col()
            .key("flow-split")
            .role("group")
            .label("Execution Graph")
            .gap(12.0)
            .grow(1.0)
            .min_h(0.0)
            .w_full()
            .child(graph_el)
            .children(form)
    };
    col()
        .key("flow")
        .role("group")
        .label("Flow")
        .gap(10.0)
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .on_key(keys)
        .on_layout(|app: &mut App, [_, _, _, height]| {
            if let Some(record) = &mut app.record.open
                && (record.flow_height - height).abs() > 0.5
            {
                record.flow_height = height;
                if let Some(map) = &mut app.flow {
                    map.reveal = map.inspected();
                }
            }
        })
        .child(bar)
        .children(strip)
        .child(
            col()
                .key("flow-body")
                .gap(0.0)
                .grow(1.0)
                .min_h(0.0)
                .w_full()
                .child(body)
                .child(
                    text(map.announcement.clone())
                        .key("flow-announcement")
                        .live_region(LiveRegion::Polite)
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .h(0.0)
                        .min_h(0.0),
                ),
        )
}

fn flow_bar(
    app: &App,
    record: &Record,
    map: &flow::FlowMap,
    rollup: model::Rollup,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let live = app.record_live();
    let acting = app.record_archived().is_none() && app.flow_return.is_none();
    let read = match &record.runs {
        Some(Ok(Some(read))) if record.task.is_some() && !read.runs.is_empty() => Some(read),
        _ => None,
    };
    let total = rollup.active
        + rollup.needs_you
        + rollup.done
        + rollup.queued
        + rollup.held
        + rollup.failed;
    let pill = |key: &str, label: String, filter: model::Filter| {
        Button::new(label)
            .variant(if record.flow_filter == filter {
                ButtonVariant::Outline
            } else {
                ButtonVariant::Ghost
            })
            .control_size(ControlSize::Small)
            .pressed(record.flow_filter == filter)
            .on_press(move |app: &mut App| app.flow_filter_set(filter))
            .build(k)
            .key(key.to_string())
    };
    let mut filters = vec![
        pill(
            "flow-filter-all",
            format!("All {total}"),
            model::Filter::All,
        ),
        pill(
            "flow-filter-active",
            format!("Active {}", rollup.active),
            model::Filter::Active,
        ),
        pill(
            "flow-filter-needs-you",
            format!("Needs you {}", rollup.needs_you),
            model::Filter::NeedsYou,
        ),
        pill(
            "flow-filter-done",
            format!("Done {}", rollup.done),
            model::Filter::Done,
        ),
        pill(
            "flow-filter-queued",
            format!("Queued {}", rollup.queued),
            model::Filter::Queued,
        ),
    ];
    if rollup.held > 0 {
        filters.push(pill(
            "flow-filter-held",
            format!("Held {}", rollup.held),
            model::Filter::Held,
        ));
    }
    if rollup.failed > 0 {
        filters.push(pill(
            "flow-filter-failed",
            format!("Failed {}", rollup.failed),
            model::Filter::Failed,
        ));
    }
    let density = |key: &str, label: &str, value: model::Density| {
        Button::new(label.to_string())
            .variant(if record.flow_density == value {
                ButtonVariant::Outline
            } else {
                ButtonVariant::Ghost
            })
            .control_size(ControlSize::Small)
            .pressed(record.flow_density == value)
            .on_press(move |app: &mut App| app.flow_density_set(value))
            .build(k)
            .key(key.to_string())
    };
    let density_row = row()
        .gap(4.0)
        .center_y()
        .child(density(
            "flow-density-detailed",
            "Detailed",
            model::Density::Detailed,
        ))
        .child(density(
            "flow-density-compact",
            "Compact",
            model::Density::Compact,
        ));
    let lane = map
        .flow
        .lanes
        .iter()
        .find(|l| l.run == record.run)
        .or(map.flow.lanes.first())
        .filter(|_| acting);
    let lane_row = lane.map(|lane| {
        row().key("lane-actions").gap(6.0).center_y().children(
            lane_actions(lane, live)
                .iter()
                .map(|a| action_button(a, format!("lane-{}", slug(&a.label)), k)),
        )
    });
    let next = next_move(&map.flow).filter(|_| acting).and_then(|next| {
        let node = crate::flow::actions::as_run(next.node);
        let action = crate::flow::actions::flow_action(&next.action, &node, next.lane, live)?;
        let tone = match action.tone {
            Tone::Error => k.c.danger,
            Tone::Warning => k.c.warning,
            Tone::Neutral => k.c.info,
        };
        Some(
            row()
                .key("next-move")
                .gap(12.0)
                .center_y()
                .padding(10.0)
                .grow(1.0)
                .min_w(0.0)
                .radius(k.radius.md)
                .fill(tone.bg)
                .border(1.0, tone.border)
                .child(crate::flow::glyph::glyph(&next.node.state, 18.0, k))
                .child(
                    col()
                        .gap(2.0)
                        .grow(1.0)
                        .min_w(0.0)
                        .child(
                            text(format!("Next: {}", next.node.title))
                                .font(k.ty.text_small_medium)
                                .color(k.c.text_strong),
                        )
                        .children(next.notice.map(|n| quiet(n, k))),
                )
                .child(action_button(&action, "next-action".into(), k)),
        )
    });
    let notice = map
        .flow
        .notice
        .clone()
        .flatten()
        .filter(|_| acting && next.is_none())
        .map(|n| {
            row()
                .key("flow-notice")
                .grow(1.0)
                .min_w(0.0)
                .padding(10.0)
                .radius(k.radius.md)
                .fill(k.c.warning.bg)
                .child(
                    text(n)
                        .font(k.ty.text_xsmall)
                        .color(k.c.warning.fg)
                        .wrap()
                        .grow(1.0)
                        .min_w(0.0),
                )
        });
    let current_marks = read.and_then(|read| {
        let lines = run_lines(
            read,
            task_changes(record),
            &record.run,
            &|installation| super::overview::machine_of(app, installation),
            now(),
        );
        let line = lines.iter().find(|line| line.run == record.run)?;
        if !line.marks.iter().any(|mark| mark.to.is_some()) {
            return None;
        }
        Some(
            row()
                .key("flow-current-marks")
                .gap(4.0)
                .center_y()
                .children(run_marks(line, k)),
        )
    });
    let return_button = app.flow_return.as_ref().map(|_| {
        Button::new("Return to current Run")
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .on_press(App::flow_return_to_current)
            .build(k)
            .key("flow-return-current")
    });
    let menu = flow_run_menu(app, record, map, read, &record.run, k, layer);
    let mut bar = row()
        .key("flow-bar")
        .role("group")
        .label("Flow controls")
        .gap(8.0)
        .center_y()
        .wrap()
        .w_full()
        .children(filters)
        .child(density_row);
    if let Some(button) = return_button {
        bar = bar.child(button);
    }
    if let Some(marks) = current_marks {
        bar = bar.child(marks);
    }
    if let Some(menu) = menu {
        bar = bar.child(menu);
    }
    if let Some(lane_row) = lane_row {
        bar = bar.child(lane_row);
    }
    if let Some(next) = next {
        bar = bar.child(next);
    } else if let Some(notice) = notice {
        bar = bar.child(notice);
    } else if map.selected.is_none() && app.flow_target().is_none() {
        bar = bar.child(
            text("Choose a Step to see its work. Arrow keys move between Steps and Changes.")
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint)
                .grow(1.0)
                .min_w(0.0),
        );
    }
    bar
}

fn flow_attention(items: &[model::Attention], k: &Kit) -> El {
    let first = &items[0];
    let said = first.said.clone().unwrap_or_default();
    let label = if said.is_empty() {
        format!("Attention: {}", first.title)
    } else {
        format!("Attention: {} — {said}", first.title)
    };
    let target = first.target.clone();
    let more = items.len().saturating_sub(1);
    let colors = crate::flow::glyph::colors(first.shown, k);
    let asks = first.shown == model::Shown::NeedsYou;
    row()
        .key("flow-attention")
        .role("status")
        .label(label)
        .gap(10.0)
        .center_y()
        .padding(10.0)
        .w_full()
        .radius(k.radius.md)
        .fill(colors.bg)
        .border(1.0, colors.border)
        .child(crate::flow::glyph::mark(first.shown, 16.0, k))
        .child(
            col()
                .gap(2.0)
                .grow(1.0)
                .min_w(0.0)
                .child(
                    text(format!(
                        "{} {}",
                        first.title,
                        crate::flow::glyph::word(first.shown)
                    ))
                    .font(k.ty.text_small_medium)
                    .color(k.c.text_strong),
                )
                .children((!said.is_empty()).then(|| {
                    text(said.clone())
                        .font(k.ty.text_xsmall)
                        .color(colors.fg)
                        .wrap()
                        .w_full()
                })),
        )
        .children((more > 0).then(|| {
            text(format!("+{more} more"))
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted)
        }))
        .child(
            Button::new(if asks { "Inspect & Answer" } else { "Inspect" })
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(move |app: &mut App| app.select(target.clone()))
                .build(k)
                .key("flow-attention-jump"),
        )
}

fn flow_history(
    app: &App,
    record: &Record,
    map: &flow::FlowMap,
    k: &Kit,
    layer: &mut Vec<El>,
) -> Option<El> {
    let read = match &record.runs {
        Some(Ok(Some(read))) if record.task.is_some() && !read.runs.is_empty() => read,
        _ => return None,
    };
    let lines = run_lines(
        read,
        task_changes(record),
        &record.run,
        &|installation| super::overview::machine_of(app, installation),
        now(),
    );
    let earlier = history(read, &record.run, Some(&map.flow)).earlier;
    let earlier_lines: Vec<&RunLine> = lines
        .iter()
        .filter(|line| earlier.iter().any(|run| run == &line.run))
        .collect();
    if earlier_lines.is_empty() {
        return None;
    }
    let count = earlier_lines.len();
    let count_label = if count == 1 {
        "1 earlier run".to_string()
    } else {
        format!("{count} earlier runs")
    };
    let superseded = earlier_lines.iter().any(|line| {
        line.greyed
            || line
                .marks
                .iter()
                .any(|mark| mark.said.to_lowercase().contains("superseded"))
    });
    let label = if superseded {
        format!("{count_label} · Superseded")
    } else {
        count_label
    };
    let toggle = Button::new(label)
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .expanded(record.flow_history_open)
        .on_press(App::flow_history_toggle)
        .build(k)
        .key("flow-history-toggle");
    let mut rail = col()
        .key("flow-history")
        .role("group")
        .label("Earlier runs")
        .gap(6.0)
        .w_full()
        .child(row().gap(8.0).center_y().w_full().child(toggle));
    if record.flow_history_open {
        let mut body = col().key("flow-history-body").gap(6.0).w_full();
        for line in earlier_lines {
            let pick = line.run.clone();
            let words = Button::new(line.said.clone())
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |app: &mut App| app.flow_previous(pick.clone()))
                .build(k)
                .key(format!("flow-history-{}", line.run))
                .opacity(if line.greyed { 0.55 } else { 1.0 });
            let marks = run_marks(line, k);
            let menu = flow_run_menu(app, record, map, Some(read), &line.run, k, layer);
            body = body.child(
                col()
                    .key(format!("flow-history-line-{}", line.run))
                    .role("group")
                    .label(line.said.clone())
                    .gap(4.0)
                    .w_full()
                    .child(
                        row()
                            .gap(8.0)
                            .center_y()
                            .wrap()
                            .w_full()
                            .child(words)
                            .children(marks)
                            .children(menu),
                    ),
            );
        }
        if read.older > 0.0 {
            body = body.child(
                Button::new("Older Runs")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(App::older_task_runs)
                    .build(k)
                    .key("flow-runs-older"),
            );
        }
        rail = rail.child(body);
    }
    Some(rail)
}

fn flow_run_menu(
    app: &App,
    record: &Record,
    map: &flow::FlowMap,
    read: Option<&TaskRunsSuccess>,
    run: &str,
    k: &Kit,
    layer: &mut Vec<El>,
) -> Option<El> {
    if app.record_archived().is_some() {
        return None;
    }
    let read = read?;
    let later = later_runs(read, run, Some(&map.flow));
    let take = take_over(read, run, app.task_of_record()).is_some();
    if later.is_empty() && !take {
        return None;
    }
    let run = run.to_string();
    let open = record.flow_run_menu.as_deref() == Some(run.as_str());
    let toggle_run = run.clone();
    let trigger = IconButton::new(&icons::MORE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(format!("Run actions for Run {run}"))
        .help("Run actions")
        .expanded(open)
        .on_press(move |app: &mut App| app.flow_run_menu_toggle(&toggle_run))
        .build(k)
        .key(format!("flow-run-menu-{run}"));
    let mut menu = Menu::new(format!("flow-run-actions-{run}"))
        .trigger(trigger)
        .open(open)
        .placement(Placement::BottomEnd)
        .label("Run actions")
        .on_close(|app: &mut App| app.flow_run_menu_close());
    if !later.is_empty() {
        let pick = run.clone();
        menu = menu.item(
            MenuItem::new("Mark superseded by…")
                .key(format!("flow-supersede-{run}"))
                .on_select(move |app: &mut App| {
                    app.flow_run_menu_close();
                    app.mark_superseded(pick.clone());
                }),
        );
    }
    if take {
        let pick = run.clone();
        menu = menu.item(
            MenuItem::new("Take over in a new Run…")
                .key(format!("flow-take-over-{run}"))
                .on_select(move |app: &mut App| {
                    app.flow_run_menu_close();
                    app.take_over_run(pick.clone());
                }),
        );
    }
    Some(menu.build(k, layer))
}

fn micro_button(
    phase: &model::Phase,
    change: &model::Change,
    step: &model::MicroStep,
    target: Option<&model::Target>,
    density: model::Density,
    now: f64,
    k: &Kit,
) -> El {
    let chosen = matches!(
        target,
        Some(model::Target::Change { step: at, entry, micro: Some(micro) })
            if at == &phase.spot && entry == &change.entry && micro == &step.id
    );
    let spot = phase.spot.clone();
    let entry = change.entry.clone();
    let id = step.id.clone();
    let colors = if chosen {
        collie_desktop_theme::tones(k.dark).brand
    } else {
        crate::flow::glyph::colors(step.shown, k)
    };
    let took = match (step.started, step.ended) {
        (Some(start), Some(end)) => Some(end - start),
        (Some(start), None) if step.shown == model::Shown::Running => Some(now - start),
        _ => None,
    }
    .map(model::duration);
    let word = crate::flow::glyph::word(step.shown);
    let (height, pad, font) = match density {
        model::Density::Detailed => (24.0, 8.0, k.ty.text_xsmall),
        model::Density::Compact => (21.0, 6.0, k.ty.small),
    };
    row()
        .key(format!("flow-micro-{}-{}", change.entry, step.id))
        .role("button")
        .label(match &took {
            Some(took) => format!("{} · {word} · {took}", step.label),
            None => format!("{} · {word}", step.label),
        })
        .gap(5.0)
        .center_y()
        .h(height)
        .px(pad)
        .radius(k.radius.sm)
        .fill(colors.bg)
        .border(
            if chosen { 1.5 } else { 1.0 },
            if chosen { colors.icon } else { colors.border },
        )
        .hover(k.c.surface_hover)
        .hover_border(k.c.border_strong)
        .on_press(move |app: &mut App| {
            app.select(model::Target::Change {
                step: spot.clone(),
                entry: entry.clone(),
                micro: Some(id.clone()),
            })
        })
        .child(crate::flow::glyph::mark(step.shown, 12.0, k))
        .child(text(step.label.clone()).font(font).color(colors.fg))
        .children(took.map(|took| text(took).font(font).color(colors.fg)))
}

fn armed_pause_badge(key: String, by: &str, k: &Kit) -> El {
    text("PAUSE")
        .key(key)
        .label(format!("pause armed by {by}"))
        .font(k.ty.text_xsmall_medium)
        .color(k.c.warning.fg)
        .px(4.0)
        .py(1.0)
        .radius(k.radius.sm)
        .fill(k.c.warning.bg)
}

fn change_lane(
    phase: &model::Phase,
    change: &model::Change,
    target: Option<&model::Target>,
    density: model::Density,
    now: f64,
    k: &Kit,
) -> El {
    let focused = matches!(
        target,
        Some(model::Target::Change { step, entry, .. })
            if step == &phase.spot && entry == &change.entry
    );
    let spot = phase.spot.clone();
    let entry = change.entry.clone();
    let colors = crate::flow::glyph::colors(change.shown, k);
    let label = format!(
        "Change run {}, {}",
        change.name,
        crate::flow::glyph::word(change.shown)
    );
    let open_key = format!("flow-change-open-{}", change.entry);
    let iris = collie_desktop_theme::tones(k.dark).brand;
    let queued = change.shown == model::Shown::Queued;
    let lane_frame = |lane: El| {
        let lane = lane
            .fill(if queued {
                rune::Color::TRANSPARENT
            } else {
                k.c.layer_01
            })
            .hover(k.c.surface_hover)
            .hover_border(k.c.border_strong);
        match (focused, queued) {
            (true, _) => lane.border(1.5, iris.icon),
            (false, true) => lane.border(1.0, colors.border).border_dash(4.0, 3.0),
            (false, false) => lane.border(1.0, colors.border),
        }
    };
    let select = move |app: &mut App| {
        app.select(model::Target::Change {
            step: spot.clone(),
            entry: entry.clone(),
            micro: None,
        })
    };
    let micros =
        || {
            row().gap(4.0).center_y().flex_wrap().children(
                change.steps.iter().enumerate().flat_map(|(at, step)| {
                    let sep = (at > 0).then(|| {
                        text("›")
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_muted)
                            .a11y_hidden()
                    });
                    sep.into_iter().chain(std::iter::once(micro_button(
                        phase, change, step, target, density, now, k,
                    )))
                }),
            )
        };
    match density {
        model::Density::Detailed => {
            let mut header = row()
                .gap(8.0)
                .center_y()
                .w_full()
                .child(crate::flow::glyph::mark(change.shown, 16.0, k));
            header = header
                .child(
                    text(change.name.clone())
                        .font(k.ty.ui_medium)
                        .color(if change.shown == model::Shown::Queued {
                            k.c.text_muted
                        } else {
                            k.c.text_strong
                        })
                        .truncate(),
                )
                .child(
                    text(crate::flow::glyph::word(change.shown))
                        .font(k.ty.text_xsmall_medium)
                        .color(colors.fg),
                );
            if let Some(branch) = &change.branch {
                header = header.child(
                    text(branch.clone())
                        .font(k.ty.mono)
                        .color(k.c.text_muted)
                        .truncate(),
                );
            }
            if let Some(heartbeat) = &change.heartbeat {
                header = header.child(
                    text(heartbeat.clone())
                        .font(k.ty.text_xsmall)
                        .color(
                            if matches!(change.shown, model::Shown::NeedsYou | model::Shown::Failed)
                            {
                                colors.fg
                            } else {
                                k.c.text_muted
                            },
                        )
                        .truncate()
                        .grow(1.0)
                        .min_w(0.0),
                );
            } else {
                header = header.child(rune::spacer());
            }
            if let Some(mr) = &change.mr {
                header = header.child(
                    text(format!("MR {}", mr.id))
                        .font(k.ty.mono)
                        .color(k.c.success.fg)
                        .truncate(),
                );
            }
            if let Some(model) = &change.model {
                header = header.child(
                    text(model.clone())
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_muted)
                        .truncate(),
                );
            }
            if let Some(by) = &change.pause {
                header = header.child(armed_pause_badge(
                    format!(
                        "flow-pause-change-{}-{}-{}",
                        phase.spot.run, phase.spot.node, change.entry
                    ),
                    by,
                    k,
                ));
            }
            let elapsed = match (change.started, change.ended) {
                (Some(start), Some(end)) => Some(end - start),
                (Some(start), None) if change.shown != model::Shown::Queued => Some(now - start),
                _ => None,
            };
            if let Some(elapsed) = elapsed {
                header = header.child(
                    text(model::duration(elapsed))
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_muted),
                );
            }
            lane_frame(
                col()
                    .key(format!("flow-change-{}", change.entry))
                    .role("group")
                    .label(label.clone())
                    .focusable(true)
                    .focus_selected(focused)
                    .gap(8.0)
                    .py(10.0)
                    .px(12.0)
                    .w_full()
                    .radius(k.radius.md),
            )
            .child(
                col()
                    .key(open_key)
                    .role("button")
                    .label(label)
                    .gap(6.0)
                    .w_full()
                    .on_press(select)
                    .child(header)
                    .child(micros()),
            )
        }
        model::Density::Compact => lane_frame(
            col()
                .key(format!("flow-change-{}", change.entry))
                .role("group")
                .label(label.clone())
                .focusable(true)
                .focus_selected(focused)
                .gap(5.0)
                .py(7.0)
                .px(10.0)
                .w_full()
                .radius(k.radius.md),
        )
        .child(
            row()
                .key(open_key)
                .role("button")
                .label(label)
                .gap(6.0)
                .center_y()
                .w_full()
                .on_press(select)
                .child(crate::flow::glyph::mark(change.shown, 14.0, k))
                .child(
                    text(change.name.clone())
                        .font(k.ty.text_small_medium)
                        .color(if change.shown == model::Shown::Queued {
                            k.c.text_muted
                        } else {
                            k.c.text_strong
                        })
                        .truncate(),
                )
                .children(change.pause.as_ref().map(|by| {
                    armed_pause_badge(
                        format!(
                            "flow-pause-change-{}-{}-{}",
                            phase.spot.run, phase.spot.node, change.entry
                        ),
                        by,
                        k,
                    )
                }))
                .child(rune::spacer())
                .child(micros()),
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn phase_block(
    map: &flow::FlowMap,
    phase: &model::Phase,
    target: Option<&model::Target>,
    density: model::Density,
    now: f64,
    acting: bool,
    live: bool,
    k: &Kit,
) -> El {
    let selected = matches!(target, Some(model::Target::Step(spot)) if spot == &phase.spot);
    let checked = selected
        || matches!(
            target,
            Some(model::Target::Change { step, .. }) if step == &phase.spot
        );
    let said = phase.said.clone().filter(|said| !said.is_empty());
    let mut label = match &said {
        Some(said) => format!(
            "{}, {}, {said}",
            phase.title,
            crate::flow::glyph::word(phase.shown)
        ),
        None => format!("{}, {}", phase.title, crate::flow::glyph::word(phase.shown)),
    };
    if let Some(by) = &phase.pause {
        label = format!("{label}, pause armed by {by}");
    }
    let pause_badge = phase.pause.as_ref().map(|_| {
        text("PAUSE")
            .key(format!("flow-pause-{}-{}", phase.spot.run, phase.spot.node))
            .font(k.ty.text_xsmall_medium)
            .color(k.c.warning.fg)
            .px(4.0)
            .py(1.0)
            .radius(k.radius.sm)
            .fill(k.c.warning.bg)
    });
    let key = format!("flow-{}-{}", phase.spot.run, phase.spot.node);
    let run = phase.spot.run.clone();
    let node = phase.spot.node.clone();
    let colors = crate::flow::glyph::colors(phase.shown, k);
    let mut step_row = row()
        .key(key.clone())
        .role("button")
        .label(label)
        .focusable(true)
        .focus_selected(selected)
        .checked(checked)
        .gap(9.0)
        .center_y()
        .padding(10.0)
        .w_full()
        .radius(k.radius.md)
        .fill(match phase.shown {
            model::Shown::NeedsYou | model::Shown::Failed => colors.bg,
            _ if selected => k.c.layer_03,
            _ => k.c.layer_02,
        })
        .border(
            if selected { 1.5 } else { 1.0 },
            if selected {
                k.c.border_strong
            } else {
                colors.border
            },
        )
        .hover(k.c.surface_hover)
        .on_press(move |app: &mut App| {
            app.select(model::Target::Step(flow::Spot {
                run: run.clone(),
                node: node.clone(),
            }))
        })
        .child(crate::flow::glyph::mark(phase.shown, 16.0, k))
        .child(
            col()
                .gap(1.0)
                .grow(1.0)
                .min_w(0.0)
                .child(
                    text(phase.title.clone())
                        .font(k.ty.ui_medium)
                        .color(if phase.shown == model::Shown::Queued {
                            k.c.text_muted
                        } else {
                            k.c.text_strong
                        })
                        .truncate(),
                )
                .children(said.clone().map(|said| {
                    text(said)
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_muted)
                        .truncate()
                })),
        )
        .children(pause_badge)
        .child(
            text(crate::flow::glyph::word(phase.shown))
                .font(k.ty.text_xsmall)
                .color(colors.fg),
        );
    if map.reveal.as_ref() == Some(&phase.spot) {
        let scroll_key = key.clone();
        step_row = step_row.on_layout_tx(move |app: &mut App, _, tx: &mut Tx| {
            let take = app
                .flow
                .as_mut()
                .is_some_and(|map| map.reveal.take().is_some());
            if take {
                tx.scroll_into_view(scroll_key.clone());
            }
        });
    }
    let mut block = col()
        .key(format!("flow-phase-{}-{}", phase.spot.run, phase.spot.node))
        .gap(8.0)
        .w_full()
        .child(step_row);
    if !phase.waves.is_empty() {
        let queued_boundary = phase
            .waves
            .iter()
            .find(|wave| {
                wave.changes
                    .iter()
                    .all(|change| change.shown == model::Shown::Queued)
            })
            .map(|wave| wave.n);
        let offers_pause = acting
            && live
            && flow::node_at(&map.flow, &phase.spot).is_some_and(|node| {
                let target = node
                    .pause_target
                    .clone()
                    .flatten()
                    .unwrap_or_else(|| node.id.clone());
                target == node.id
                    && (node.primary.clone().flatten() == Some(Primary::Pause)
                        || node
                            .actions
                            .as_ref()
                            .is_some_and(|actions| actions.contains(&Primary::Pause)))
            });
        let mut waves = col().gap(10.0).w_full();
        for wave in &phase.waves {
            let all_queued = wave
                .changes
                .iter()
                .all(|change| change.shown == model::Shown::Queued);
            let rail = rune::el()
                .key(format!(
                    "flow-wave-rail-{}-{}-{}",
                    phase.spot.run, phase.spot.node, wave.n
                ))
                .w(1.5)
                .a11y_hidden();
            let rail = if all_queued {
                rail.border(0.75, k.c.border_base).border_dash(4.0, 4.0)
            } else {
                rail.fill(k.c.border_base)
            };
            let wave_label = if wave.n > 1 && all_queued {
                format!("Wave {} — queued · depends on Wave {}", wave.n, wave.n - 1)
            } else {
                format!(
                    "Wave {} — {} parallel Change{}",
                    wave.n,
                    wave.changes.len(),
                    if wave.changes.len() == 1 { "" } else { "s" }
                )
            };
            let wave_pause = if Some(wave.n) == queued_boundary {
                phase.pause.as_deref()
            } else {
                None
            };
            let wave_name = match wave_pause {
                Some(by) => format!("{wave_label}, pause armed by {by}"),
                None => wave_label.clone(),
            };
            let mut header = row().gap(6.0).center_y().pl(16.0).child(
                text(wave_label)
                    .font(k.ty.text_xsmall_medium)
                    .color(k.c.text_muted),
            );
            if let Some(by) = wave_pause {
                header = header.child(armed_pause_badge(
                    format!(
                        "flow-pause-wave-{}-{}-{}",
                        phase.spot.run, phase.spot.node, wave.n
                    ),
                    by,
                    k,
                ));
            }
            if offers_pause && Some(wave.n) == queued_boundary {
                let paused = wave_pause.is_some();
                let run = phase.spot.run.clone();
                let before = phase.spot.node.clone();
                let label = if paused {
                    format!("Disarm pause before Wave {}", wave.n)
                } else {
                    format!("Pause before Wave {}", wave.n)
                };
                header = header.child(
                    Button::new(label)
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(move |app: &mut App| {
                            app.run_effect(crate::flow::actions::Effect::Write(
                                crate::flow::actions::control(
                                    &run,
                                    ControlControl::Hold,
                                    !paused,
                                    Some(before.clone()),
                                ),
                            ));
                        })
                        .build(k)
                        .key(format!(
                            "flow-wave-pause-{}-{}-{}",
                            phase.spot.run, phase.spot.node, wave.n
                        )),
                );
            }
            let mut wave_col = col()
                .key(format!(
                    "flow-wave-{}-{}-{}",
                    phase.spot.run, phase.spot.node, wave.n
                ))
                .role("group")
                .label(wave_name)
                .gap(7.0)
                .grow(1.0)
                .min_w(0.0)
                .child(header);
            for change in &wave.changes {
                wave_col = wave_col.child(
                    row()
                        .w_full()
                        .child(
                            rune::el()
                                .key(format!("flow-lane-tick-{}", change.entry))
                                .w(16.0)
                                .h(1.5)
                                .mt(20.0)
                                .fill(k.c.border_base)
                                .a11y_hidden(),
                        )
                        .child(
                            col()
                                .grow(1.0)
                                .min_w(0.0)
                                .child(change_lane(phase, change, target, density, now, k)),
                        ),
                );
            }
            waves = waves.child(
                row()
                    .w_full()
                    .pl(10.0)
                    .items_stretch()
                    .child(rail)
                    .child(wave_col),
            );
        }
        block = block.child(waves);
    }
    block
}

/// The spine beside a Step: its dot, joined to the Step before and run on to the next, dashed
/// toward one still queued.
fn phase_rail(
    prev: Option<&model::Phase>,
    phase: &model::Phase,
    next: Option<&model::Phase>,
    k: &Kit,
) -> El {
    let colors = crate::flow::glyph::colors(phase.shown, k);
    let line = |el: El, dashed: bool| {
        let el = el.w(1.5).a11y_hidden();
        if dashed {
            el.border(0.75, k.c.border_base).border_dash(4.0, 4.0)
        } else {
            el.fill(k.c.border_base)
        }
    };
    let queued = |p: &model::Phase| p.shown == model::Shown::Queued;
    col()
        .w(20.0)
        .items_center()
        .child(match prev {
            Some(_) => line(rune::el().h(14.0), queued(phase)),
            None => rune::el().h(14.0).a11y_hidden(),
        })
        .child(
            rune::el()
                .size(10.0, 10.0)
                .radius(5.0)
                .fill(colors.bg)
                .border(1.5, colors.border)
                .a11y_hidden(),
        )
        .children(next.map(|next| {
            line(
                rune::el()
                    .key(format!(
                        "flow-connector-{}-{}",
                        phase.spot.run, phase.spot.node
                    ))
                    .grow(1.0)
                    .min_h(16.0),
                queued(next),
            )
        }))
}

fn flow_graph(
    app: &App,
    map: &flow::FlowMap,
    graph: &model::Graph,
    target: Option<&model::Target>,
    history_el: Option<El>,
    now: f64,
    k: &Kit,
) -> El {
    let acting = app.record_archived().is_none() && app.flow_return.is_none();
    let live = acting && app.record_live();
    let mut content = col().w_full().padding(8.0);
    if let Some(history_el) = history_el {
        content = content.child(col().w_full().pb(12.0).child(history_el));
    }
    for (at, phase) in graph.phases.iter().enumerate() {
        let prev = at.checked_sub(1).and_then(|at| graph.phases.get(at));
        let next = graph.phases.get(at + 1);
        content = content.child(
            row()
                .w_full()
                .gap(10.0)
                .items_stretch()
                .child(phase_rail(prev, phase, next, k))
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .pb(if next.is_some() { 14.0 } else { 0.0 })
                        .child(phase_block(
                            map,
                            phase,
                            target,
                            app.record
                                .open
                                .as_ref()
                                .map_or(model::Density::Detailed, |r| r.flow_density),
                            now,
                            acting,
                            live,
                            k,
                        )),
                ),
        );
    }
    let rail = col()
        .key("flow-map-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .scroll_anchor()
        .scroll_edge_fade(16.0)
        .child(content);
    col()
        .key("flow-graph")
        .role("group")
        .label("Execution Graph")
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .w_full()
        .focus_group()
        .focus_follows()
        .on_layout(|app: &mut App, [_, _, width, _]| {
            if let Some(map) = &mut app.flow
                && (map.width - width).abs() > 0.5
            {
                map.width = width;
            }
        })
        .child(collie_desktop_chat::glide::smooth::<App>(
            rail,
            "flow-map-scroll",
        ))
}

fn task_changes(record: &Record) -> Option<&TaskChangesSuccess> {
    match &record.changes {
        Some(Ok(Some(read))) => Some(read),
        _ => None,
    }
}

fn run_marks(line: &RunLine, k: &Kit) -> Vec<El> {
    line.marks
        .iter()
        .map(|mark| match &mark.to {
            Some(to) => {
                let pick = to.clone();
                let on = mark.on.clone();
                Button::new(mark.said.clone())
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(move |app: &mut App| app.follow_hand_over(pick.clone(), on.clone()))
                    .build(k)
                    .key(format!("mark-{to}"))
            }
            None => quiet(mark.said.clone(), k),
        })
        .collect()
}

fn tell_controls(record: &Record, k: &Kit) -> El {
    col()
        .key("inspector-tell")
        .gap(6.0)
        .w_full()
        .child(
            TextInput::new(&record.tell)
                .width(None)
                .placeholder("Tell the agent directly…")
                .label("Tell the agent")
                .on_edit(|app: &mut App| {
                    &mut app.record.open.as_mut().expect("an open record").tell
                })
                .on_submit(|app: &mut App, _| app.send_tell())
                .build(k)
                .key("tell-input"),
        )
        .child(
            row().gap(6.0).center_y().w_full().child(
                Button::new("Send")
                    .variant(ButtonVariant::Submit)
                    .control_size(ControlSize::Small)
                    .on_press(App::send_tell)
                    .build(k)
                    .key("tell-send"),
            ),
        )
}

fn discuss_control(k: &Kit) -> El {
    row()
        .key("inspector-discuss")
        .gap(6.0)
        .center_y()
        .w_full()
        .child(
            Button::new("Discuss in Flock chat")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(App::discuss_in_flock)
                .build(k)
                .key("discuss-in-flock"),
        )
}

/// The open decision and proposal of `node`, answered inline in its Run.
fn decision_card(record: &Record, node: &NodeRun, run: &str, acting: bool, k: &Kit) -> Option<El> {
    if !acting {
        return None;
    }
    let mut cards: Vec<El> = Vec::new();
    if let Some(asked) = node
        .questions
        .iter()
        .find(|q| q.id.is_some() && q.open.unwrap_or(q.answered.is_none()))
        && let Some(id) = asked.id.clone()
    {
        let options = asked.options.clone().flatten().unwrap_or_default();
        let has_options = !options.is_empty();
        let title = asked
            .text
            .clone()
            .flatten()
            .unwrap_or_else(|| asked.name.clone());
        let question = id.clone();
        let target_run = run.to_string();
        let bound = record
            .decision_for
            .as_ref()
            .is_some_and(|(bound_run, bound_question)| bound_run == run && bound_question == &id);
        let selected = bound.then(|| record.decision.clone()).flatten();
        let option_rows: Vec<El> = options
            .iter()
            .map(|option| {
                let chosen = selected.as_deref() == Some(option.id.as_str());
                let pick = option.id.clone();
                let bind_run = target_run.clone();
                let bind_question = question.clone();
                let recommended = option.recommended == Some(true);
                let label = if recommended {
                    format!("{} · Recommended", option.title)
                } else {
                    option.title.clone()
                };
                let mut option_el = col().gap(2.0).w_full().child(
                    Button::new(option.title.clone())
                        .variant(if chosen {
                            ButtonVariant::Outline
                        } else {
                            ButtonVariant::Ghost
                        })
                        .pressed(chosen)
                        .on_press(move |app: &mut App| {
                            if let Some(record) = &mut app.record.open {
                                record.decision = Some(pick.clone());
                                record.decision_for =
                                    Some((bind_run.clone(), bind_question.clone()));
                            }
                        })
                        .build(k)
                        .key(format!("decision-option-{}", option.id))
                        .label(label),
                );
                let subtitle = option
                    .subtitle
                    .clone()
                    .filter(|said| !said.trim().is_empty());
                let subtitle = match (recommended, subtitle) {
                    (true, Some(said)) => Some(format!("Recommended · {said}")),
                    (true, None) => Some("Recommended".to_string()),
                    (false, said) => said,
                };
                if let Some(subtitle) = subtitle {
                    option_el = option_el.child(
                        text(subtitle)
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_base)
                            .wrap()
                            .w_full(),
                    );
                }
                if let Some(detail) = option.detail.clone().filter(|said| !said.trim().is_empty()) {
                    option_el = option_el.child(
                        text(detail)
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_muted)
                            .wrap()
                            .w_full(),
                    );
                }
                option_el
            })
            .collect();
        let answer_field = (!has_options).then(|| {
            let edit_run = target_run.clone();
            let edit_question = question.clone();
            TextInput::new(&record.decision_text)
                .width(None)
                .placeholder("Your answer")
                .label("Your answer")
                .on_edit(move |app: &mut App| {
                    let record = app.record.open.as_mut().expect("an open record");
                    record.decision_for = Some((edit_run.clone(), edit_question.clone()));
                    &mut record.decision_text
                })
                .build(k)
                .key("decision-text")
        });
        let ready = bound
            && if has_options {
                record.decision.is_some()
            } else {
                !record.decision_text.text.trim().is_empty()
            };
        let submit = Button::new("Submit answer")
            .variant(ButtonVariant::Submit)
            .disabled(!ready)
            .on_press(move |app: &mut App| {
                let value = if has_options {
                    app.record
                        .open
                        .as_ref()
                        .and_then(|record| record.decision.clone())
                } else {
                    app.record
                        .open
                        .as_ref()
                        .map(|record| record.decision_text.text.trim().to_string())
                        .filter(|value| !value.is_empty())
                };
                if let Some(value) = value {
                    app.answer_inline(target_run.clone(), question.clone(), value);
                }
            })
            .build(k)
            .key("decision-submit");
        cards.push(
            col()
                .key("decision-inline")
                .role("group")
                .label(format!("Decision needed: {title}"))
                .gap(8.0)
                .padding(10.0)
                .w_full()
                .radius(k.radius.md)
                .fill(k.c.warning.bg)
                .border(1.0, k.c.warning.border)
                .child(
                    text(title)
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_strong)
                        .wrap()
                        .w_full(),
                )
                .children(option_rows)
                .children(answer_field)
                .child(submit),
        );
    }
    if let Some(proposal) = node.proposal.clone().flatten() {
        let yes = proposal.clone();
        let no = proposal.clone();
        cards.push(
            col()
                .key("proposal-inline")
                .role("group")
                .label("Proposal")
                .gap(8.0)
                .padding(10.0)
                .w_full()
                .radius(k.radius.md)
                .fill(k.c.info.bg)
                .border(1.0, k.c.info.border)
                .child(markdown(&proposal.text, k))
                .child(
                    row()
                        .gap(8.0)
                        .child(
                            Button::new("Confirm")
                                .variant(ButtonVariant::Submit)
                                .control_size(ControlSize::Small)
                                .on_press(move |app: &mut App| {
                                    app.answer_proposal(yes.clone(), true)
                                })
                                .build(k)
                                .key("proposal-confirm"),
                        )
                        .child(
                            Button::new("Decline")
                                .variant(ButtonVariant::Outline)
                                .control_size(ControlSize::Small)
                                .on_press(move |app: &mut App| {
                                    app.answer_proposal(no.clone(), false)
                                })
                                .build(k)
                                .key("proposal-decline"),
                        ),
                ),
        );
    }
    (!cards.is_empty()).then(|| {
        col()
            .key("inspector-decisions")
            .gap(10.0)
            .w_full()
            .children(cards)
    })
}

/// A Step's or Change run's notes, each pending or delivered, with Attach, Edit and Withdraw.
fn notes_section(
    notes: &[Note],
    run: &str,
    step: &str,
    acting: bool,
    attachable: bool,
    k: &Kit,
) -> Option<El> {
    if !acting && notes.is_empty() {
        return None;
    }
    let now = now();
    let mut section_el = col()
        .key("inspector-notes")
        .role("group")
        .label("Notes")
        .gap(8.0)
        .w_full()
        .child(heading("Notes", k));
    if acting {
        section_el = section_el.child(
            Button::new("Attach note")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .disabled(!attachable)
                .on_press(App::attach_note)
                .build(k)
                .key("inspector-note"),
        );
    }
    for note in notes {
        let state = match &note.read {
            Some(at) => format!("delivered {}", when_of(at, now)),
            None => "pending".to_string(),
        };
        let (edit_run, edit_step, edit_id, edit_text) = (
            run.to_string(),
            step.to_string(),
            note.id.clone(),
            note.text.clone(),
        );
        let (gone_run, gone_id) = (run.to_string(), note.id.clone());
        let editable = acting && note.read.is_none();
        section_el = section_el.child(
            col()
                .key(format!("note-{}", note.id))
                .gap(6.0)
                .padding(10.0)
                .w_full()
                .radius(k.radius.sm)
                .fill(k.c.layer_01)
                .child(
                    text(note.text.clone())
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_base)
                        .wrap()
                        .w_full(),
                )
                .child(
                    row()
                        .gap(4.0)
                        .center_y()
                        .w_full()
                        .child(
                            text(format!(
                                "{} · {} · {state}",
                                note.by,
                                when_of(&note.at, now)
                            ))
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_faint)
                            .grow(1.0)
                            .min_w(0.0)
                            .truncate(),
                        )
                        .children(editable.then(|| {
                            Button::new("Edit")
                                .variant(ButtonVariant::Ghost)
                                .control_size(ControlSize::Small)
                                .on_press(move |app: &mut App| {
                                    app.edit_note(
                                        edit_run.clone(),
                                        edit_step.clone(),
                                        edit_id.clone(),
                                        edit_text.clone(),
                                    )
                                })
                                .build(k)
                                .key(format!("note-edit-{}", note.id))
                        }))
                        .children(editable.then(|| {
                            Button::new("Withdraw")
                                .variant(ButtonVariant::Ghost)
                                .control_size(ControlSize::Small)
                                .on_press(move |app: &mut App| {
                                    app.withdraw_note(gone_run.clone(), gone_id.clone())
                                })
                                .build(k)
                                .key(format!("note-withdraw-{}", note.id))
                        })),
                ),
        );
    }
    Some(section_el)
}

/// The selected Step's details: its state, what it is for, its actions, facts and notes.
#[allow(clippy::too_many_arguments)]
fn step_context(
    app: &App,
    record: &Record,
    spot: &flow::Spot,
    parent: &Node,
    node: &NodeRun,
    lane: Option<&Lane>,
    show_entries: bool,
    k: &Kit,
) -> El {
    let live = app.record_live();
    let acting = app.record_archived().is_none() && app.flow_return.is_none();
    let writable = acting && live;
    let can_tell = writable && app.flow_agent(node, &spot.run).is_some();
    let now = app.board.now();
    let entries = if show_entries {
        inspector::entries_of(parent)
    } else {
        Vec::new()
    };
    let timing = inspector::step_timing(node, &parent.runs, now);
    let status = inspector::status_of(node, timing.as_deref());
    let found = inspector::facts_of(node, |iso| when_of(iso, now));
    let steering = inspector::step_steering(node);
    let actions = lane
        .filter(|_| writable)
        .map(|lane| step_actions(node, lane, live))
        .unwrap_or_default();
    let shown = model::step_shown(&node.state, node.wait.as_ref().or(parent.wait.as_ref()));
    let state = crate::flow::glyph::word(shown);
    let close = IconButton::new(&icons::CLOSE)
        .label("Close the Step's details")
        .on_press(|app: &mut App| {
            if let Some(map) = &mut app.flow {
                map.selected = None;
            }
            if let Some(record) = &mut app.record.open {
                record.entry = None;
                record.part = None;
            }
        })
        .build(k)
        .key("inspector-close");
    let title = row()
        .gap(10.0)
        .center_y()
        .w_full()
        .child(crate::flow::glyph::mark(shown, 18.0, k))
        .child(
            col()
                .gap(1.0)
                .grow(1.0)
                .min_w(0.0)
                .child(
                    text(node.title.clone())
                        .key("inspector-title")
                        .font(k.ty.body_medium)
                        .color(k.c.text_strong)
                        .truncate(),
                )
                .child(
                    text(match &status {
                        Some(said) => format!("{state} · {said}"),
                        None => state.to_string(),
                    })
                    .key("inspector-status")
                    .font(k.ty.text_xsmall)
                    .color(crate::flow::glyph::colors(shown, k).fg)
                    .wrap()
                    .w_full(),
                ),
        )
        .children(steering.badge.clone().map(|b| Badge::new(b).build(k)))
        .children(map_selected(app).then_some(close));
    let purpose = (!node.description.trim().is_empty()).then(|| {
        text(node.description.trim().to_string())
            .key("inspector-purpose")
            .font(k.ty.text_small)
            .color(k.c.text_base)
            .wrap()
            .w_full()
    });
    let pause = steering.pause.clone().map(|p| quiet(p, k));
    let notes = notes_section(
        &steering.notes,
        &spot.run,
        &parent.id,
        writable,
        writable && app.revision_of_run(&spot.run).is_some(),
        k,
    );
    let entry_rows = (!entries.is_empty()).then(|| {
        section(
            "inspector-entries",
            "Runs",
            k,
            [row()
                .gap(4.0)
                .flex_wrap()
                .w_full()
                .children(entries.iter().map(|one| {
                    let id = one.id.clone();
                    let chosen = record.entry.as_deref() == Some(one.id.as_str());
                    let one_shown = model::step_shown(&one.state, one.wait.as_ref());
                    row()
                        .key(format!("entry-{}", one.id))
                        .role("button")
                        .label(format!(
                            "{}, {}",
                            one.title,
                            crate::flow::glyph::word(one_shown)
                        ))
                        .focusable(true)
                        .checked(chosen)
                        .h(26.0)
                        .px(8.0)
                        .gap(6.0)
                        .center_y()
                        .radius(k.radius.sm)
                        .fill(if chosen { k.c.layer_03 } else { k.c.layer_01 })
                        .border(
                            1.0,
                            if chosen {
                                k.c.border_strong
                            } else {
                                k.c.border_weak
                            },
                        )
                        .hover(k.c.surface_hover)
                        .on_press(move |app: &mut App| {
                            let again = app
                                .record
                                .open
                                .as_ref()
                                .is_some_and(|r| r.entry.as_deref() == Some(id.as_str()));
                            app.choose_entry((!again).then(|| id.clone()));
                        })
                        .child(crate::flow::glyph::mark(one_shown, 12.0, k))
                        .child(
                            text(one.title.clone())
                                .font(k.ty.text_xsmall)
                                .color(k.c.text_base)
                                .a11y_hidden(),
                        )
                }))],
        )
    });
    let action_row = (!actions.is_empty()).then(|| {
        row().key("step-actions").gap(6.0).flex_wrap().children(
            actions
                .iter()
                .map(|a| action_button(a, format!("action-{}", slug(&a.label)), k)),
        )
    });
    let fact_rows = (!found.is_empty()).then(|| {
        facts(found.iter().map(|f| fact(&f.label, f.value.clone(), k))).key("inspector-facts")
    });
    let rule = || {
        rune::el()
            .h(1.0)
            .w_full()
            .fill(k.c.border_weak)
            .a11y_hidden()
    };
    col()
        .key("inspector-context")
        .gap(14.0)
        .w_full()
        .child(title)
        .children(purpose)
        .children(decision_card(record, node, &spot.run, writable, k))
        .children(can_tell.then(|| tell_controls(record, k)))
        .children(acting.then(|| discuss_control(k)))
        .children(action_row)
        .children(notes)
        .children(fact_rows.map(|f| col().gap(14.0).w_full().child(rule()).child(f)))
        .children(entry_rows)
        .children(pause)
}

fn map_selected(app: &App) -> bool {
    app.flow.as_ref().is_some_and(|m| m.selected.is_some())
}

fn change_elapsed(change: &model::Change, now: f64) -> Option<f64> {
    match (change.started, change.ended) {
        (Some(start), Some(end)) => Some(end - start),
        (Some(start), None) if change.shown != model::Shown::Queued => Some(now - start),
        _ => None,
    }
}

fn mr_state_word(mr: &collie_desktop_protocol::generated::FlowLinkMr) -> &'static str {
    match mr.state {
        Some(collie_desktop_protocol::generated::FlowLinkMrState::Open) | None => "open",
        Some(collie_desktop_protocol::generated::FlowLinkMrState::Merged) => "merged",
        Some(collie_desktop_protocol::generated::FlowLinkMrState::Closed) => "closed",
    }
}

fn check_state_word(state: &GlyphState) -> &'static str {
    match state {
        GlyphState::Done => "pass",
        GlyphState::Failed => "fail",
        GlyphState::NeedsYou => "unstable",
        GlyphState::Running => "running",
        GlyphState::Waiting => "waiting",
        GlyphState::Stopped => "stopped",
        GlyphState::NotRun => "not run",
        GlyphState::Expected => "expected",
    }
}

/// A workflow Step's Inspector: the outcomes of its Wave, not an empty log box.
fn orchestrator_inspector_view(
    app: &App,
    record: &Record,
    parent: &Node,
    node: &NodeRun,
    lane: Option<&Lane>,
    phase: &model::Phase,
    k: &Kit,
) -> El {
    let attention_items = model::attention(&model::Graph {
        phases: vec![phase.clone()],
    });
    let attention = (!attention_items.is_empty()).then(|| {
        let heading_text = format!("Needs attention in {}", phase.title);
        let mut list = col()
            .key("orchestrator-attention")
            .role("group")
            .label(heading_text.clone())
            .gap(8.0)
            .w_full()
            .child(heading(&heading_text, k));
        for item in &attention_items {
            let entry = match &item.target {
                model::Target::Change { entry, .. } => Some(entry.clone()),
                model::Target::Step(_) => None,
            };
            let change = entry.as_deref().and_then(|entry| {
                phase
                    .waves
                    .iter()
                    .flat_map(|wave| &wave.changes)
                    .find(|change| change.entry == entry)
            });
            let shown = item.shown;
            let colors = crate::flow::glyph::colors(shown, k);
            let key = entry.unwrap_or_else(|| slug(&item.title));
            let target = item.target.clone();
            let said = item.said.clone().unwrap_or_default();
            let heartbeat = change.and_then(|c| c.heartbeat.clone()).unwrap_or_default();
            let micro = change
                .and_then(model::best_micro)
                .and_then(|id| {
                    change.and_then(|c| {
                        c.steps
                            .iter()
                            .find(|step| step.id == id)
                            .map(|step| step.label.clone())
                    })
                })
                .unwrap_or_default();
            let words = if micro.is_empty() {
                item.title.clone()
            } else {
                format!("{} › {micro}", item.title)
            };
            let detail = if !said.is_empty() { said } else { heartbeat };
            list = list.child(
                row()
                    .key(format!("orchestrator-attention-{key}"))
                    .role("button")
                    .label(if detail.is_empty() {
                        format!("{words}, {}", crate::flow::glyph::word(shown))
                    } else {
                        format!("{words}, {} — {detail}", crate::flow::glyph::word(shown))
                    })
                    .focusable(true)
                    .gap(8.0)
                    .center_y()
                    .padding(8.0)
                    .w_full()
                    .radius(k.radius.md)
                    .fill(colors.bg)
                    .border(1.0, colors.border)
                    .hover(k.c.surface_hover)
                    .on_press(move |app: &mut App| app.select(target.clone()))
                    .child(crate::flow::glyph::mark(shown, 14.0, k))
                    .child(
                        col()
                            .gap(2.0)
                            .grow(1.0)
                            .min_w(0.0)
                            .child(
                                text(words)
                                    .font(k.ty.text_small_medium)
                                    .color(k.c.text_strong)
                                    .truncate(),
                            )
                            .children((!detail.is_empty()).then(|| {
                                text(detail)
                                    .font(k.ty.text_xsmall)
                                    .color(colors.fg)
                                    .wrap()
                                    .w_full()
                            })),
                    ),
            );
        }
        list
    });
    let now = app.board.now();
    let mut matrix = col()
        .key("orchestrator-matrix")
        .role("group")
        .label("Progress matrix")
        .gap(8.0)
        .w_full()
        .child(heading("Progress matrix", k));
    let mut feed_events: Vec<(Option<f64>, String)> = Vec::new();
    let mut add_event = |at: Option<f64>, said: String| feed_events.push((at, said));
    if let Some(at) = parent.started.as_deref().and_then(epoch_ms) {
        add_event(Some(at), format!("{} started", phase.title));
    }
    if let Some(at) = parent.ended.as_deref().and_then(epoch_ms) {
        add_event(Some(at), format!("{} finished", phase.title));
    }
    let parent_checks = record
        .detail()
        .map(|detail| detail.verifications.as_slice())
        .unwrap_or(&[]);
    for check in parent_checks {
        if check
            .step
            .as_ref()
            .and_then(|step| step.as_ref())
            .is_some_and(|step| step == &parent.id)
        {
            let result = crate::flow::written(&check.result);
            add_event(
                epoch_ms(&check.at),
                format!("{} check {} · {result}", phase.title, check.name),
            );
        }
    }
    for wave in &phase.waves {
        let mut wave_col = col()
            .key(format!("orchestrator-wave-{}", wave.n))
            .role("group")
            .label(format!("Wave {}", wave.n))
            .gap(6.0)
            .w_full()
            .child(heading(&format!("Wave {}", wave.n), k));
        for change in &wave.changes {
            let target = model::Target::Change {
                step: phase.spot.clone(),
                entry: change.entry.clone(),
                micro: None,
            };
            let colors = crate::flow::glyph::colors(change.shown, k);
            let mut top = row()
                .key(format!("orchestrator-row-{}", change.entry))
                .role("button")
                .label(format!(
                    "{} {}, {}",
                    change.name,
                    crate::flow::glyph::word(change.shown),
                    change_elapsed(change, now).map_or_else(String::new, model::duration)
                ))
                .focusable(true)
                .gap(8.0)
                .center_y()
                .padding(8.0)
                .w_full()
                .radius(k.radius.sm)
                .fill(k.c.layer_01)
                .border(1.0, k.c.border_weak)
                .hover(k.c.surface_hover)
                .on_press(move |app: &mut App| app.select(target.clone()))
                .child(crate::flow::glyph::mark(change.shown, 14.0, k))
                .child(
                    text(change.name.clone())
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_strong)
                        .truncate(),
                )
                .child(
                    text(crate::flow::glyph::word(change.shown))
                        .font(k.ty.text_xsmall_medium)
                        .color(colors.fg),
                );
            if let Some(step) = model::best_micro(change)
                .and_then(|id| change.steps.iter().find(|step| step.id == id))
            {
                top = top.child(
                    text(format!(
                        "{} · {}",
                        step.label,
                        crate::flow::glyph::word(step.shown)
                    ))
                    .key(format!("orchestrator-active-{}", change.entry))
                    .font(k.ty.text_xsmall)
                    .color(crate::flow::glyph::colors(step.shown, k).fg),
                );
            }
            if let Some(mr) = &change.mr {
                top = top.child(
                    text(format!("MR {}", mr.id))
                        .font(k.ty.mono)
                        .color(k.c.success.fg)
                        .truncate(),
                );
            }
            if let Some(elapsed) = change_elapsed(change, now) {
                top = top.child(
                    text(model::duration(elapsed))
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_faint),
                );
            }
            let mut foot = row().gap(6.0).center_y().w_full();
            if let Some(heartbeat) = &change.heartbeat {
                foot = foot.child(
                    text(heartbeat.clone())
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_muted)
                        .truncate()
                        .grow(1.0)
                        .min_w(0.0),
                );
            }
            if let Some(model) = &change.model {
                foot = foot.child(
                    text(model.clone())
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_faint)
                        .truncate(),
                );
            }
            let mut segments = row().gap(4.0).center_y().w_full();
            if change.steps.is_empty() {
                segments = segments.child(
                    rune::el()
                        .h(6.0)
                        .grow(1.0)
                        .radius(3.0)
                        .fill(colors.icon)
                        .a11y_hidden(),
                );
            } else {
                for step in &change.steps {
                    let step_colors = crate::flow::glyph::colors(step.shown, k);
                    let target = model::Target::Change {
                        step: phase.spot.clone(),
                        entry: change.entry.clone(),
                        micro: Some(step.id.clone()),
                    };
                    segments = segments.child(
                        row()
                            .key(format!("orchestrator-seg-{}-{}", change.entry, step.id))
                            .role("button")
                            .label(format!(
                                "{} {} {}",
                                change.name,
                                step.label,
                                crate::flow::glyph::word(step.shown)
                            ))
                            .focusable(true)
                            .grow(1.0)
                            .min_w(18.0)
                            .h(18.0)
                            .center()
                            .radius(4.0)
                            .fill(step_colors.bg)
                            .border(1.0, step_colors.border)
                            .hover(k.c.surface_hover)
                            .on_press(move |app: &mut App| app.select(target.clone()))
                            .child(crate::flow::glyph::mark(step.shown, 12.0, k)),
                    );
                }
            }
            wave_col = wave_col.child(
                col()
                    .gap(4.0)
                    .w_full()
                    .child(top)
                    .child(foot)
                    .child(segments),
            );
            if let Some(started) = change.started {
                add_event(Some(started), format!("{} started", change.name));
            }
            if let Some(heartbeat) = &change.heartbeat {
                add_event(
                    change.heartbeat_at,
                    format!("{} · {heartbeat}", change.name),
                );
            }
            if let Some(attention) = &change.attention {
                add_event(
                    change.attention_at,
                    format!("{} · {attention}", change.name),
                );
            }
            for check in &change.checks {
                add_event(
                    check.at,
                    format!(
                        "{} check {} · {}",
                        change.name,
                        check.name,
                        check_state_word(&check.state)
                    ),
                );
            }
            for step in &change.steps {
                if step.shown == model::Shown::Queued {
                    continue;
                }
                let at = if step.shown == model::Shown::Running {
                    step.started
                } else {
                    step.ended
                };
                add_event(
                    at,
                    format!(
                        "{} › {} · {}",
                        change.name,
                        step.label,
                        crate::flow::glyph::word(step.shown)
                    ),
                );
            }
            if let Some(mr) = &change.mr {
                add_event(mr.at, format!("MR {} {}", mr.id, mr_state_word(mr)));
            }
            if let Some(ended) = change.ended {
                add_event(Some(ended), format!("{} finished", change.name));
            }
        }
        let queued = wave
            .changes
            .iter()
            .all(|change| change.shown == model::Shown::Queued);
        if queued {
            let said = if wave.n > 1 {
                format!(
                    "Wave {} waits for Wave {} to finish before allocating worktrees.",
                    wave.n,
                    wave.n - 1
                )
            } else {
                format!("Wave {} waits to start.", wave.n)
            };
            add_event(None, said);
        }
        matrix = matrix.child(wave_col);
    }
    drop(add_event);
    feed_events.sort_by(|a, b| {
        a.0.unwrap_or(f64::INFINITY)
            .total_cmp(&b.0.unwrap_or(f64::INFINITY))
    });
    let feed = col()
        .key("orchestrator-feed")
        .role("group")
        .label("Live wave feed")
        .gap(6.0)
        .w_full()
        .child(heading("Live wave feed", k))
        .children(
            feed_events
                .into_iter()
                .enumerate()
                .map(|(at, (when, said))| {
                    let line = when.map_or(said.clone(), |ms| {
                        format!("{} · {said}", when_of(&iso_of(ms), now))
                    });
                    text(line)
                        .key(format!("orchestrator-feed-{at}"))
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_base)
                        .wrap()
                        .w_full()
                }),
        );
    let context = step_context(app, record, &phase.spot, parent, node, lane, false, k);
    let body = col()
        .key("inspector-work")
        .role("region")
        .label(phase.title.clone())
        .gap(12.0)
        .w_full()
        .child(context)
        .children(attention)
        .child(matrix)
        .child(feed);
    panel(k)
        .key("inspector")
        .grow(1.0)
        .min_h(0.0)
        .role("group")
        .label(format!("Step {}", phase.title))
        .children(form_view(app, record, k))
        .child(scrolled("inspector-content", body))
}

fn part_tabs(parts: &[inspector::PartTab], part: Part, k: &Kit) -> Option<El> {
    (parts.len() > 1).then(|| {
        segments(k)
            .key("inspector-parts")
            .role("tablist")
            .label("Step's work")
            .focus_group()
            .gap(4.0)
            .flex_wrap()
            .w_full()
            .children(parts.iter().map(|p| {
                let value = p.value;
                let label = p.label.clone();
                segment(label.clone(), value == part, k)
                    .on_press(move |app: &mut App| app.choose_part(value))
                    .key(format!("part-{}", slug(&format!("{value:?}"))))
                    .role("tab")
                    .label(label)
            }))
    })
}

fn log_work(log: &inspector::StepLog, node: &NodeRun, k: &Kit) -> El {
    match &log.text {
        Some(lines) => col()
            .gap(6.0)
            .w_full()
            .children(log.older.map(|o| quiet(o, k)))
            .child(
                col()
                    .w_full()
                    .padding(12.0)
                    .radius(k.radius.md)
                    .fill(k.c.layer_01)
                    .border(1.0, k.c.border_weak)
                    .child(mono(lines, "inspector-log", k)),
            ),
        None => quiet(inspector::quiet_work(node), k),
    }
}

fn checks_work(checks: &[&Verification], run: Option<&str>, record: &Record, k: &Kit) -> El {
    if checks.is_empty() {
        return quiet("No checks recorded yet.", k);
    }
    col().gap(2.0).w_full().children(
        checks
            .iter()
            .map(|v| verification_row_run(v, record, run, k)),
    )
}

fn slices_work(rows: &[inspector::SliceRow], k: &Kit) -> El {
    if rows.is_empty() {
        return quiet("No slices recorded yet.", k);
    }
    col().gap(6.0).w_full().children(rows.iter().map(|slice| {
        let label = match &slice.name {
            Some(name) => format!("{}: {name}", slice.id),
            None => slice.id.clone(),
        };
        row()
            .key(format!("slice-{}", slug(&slice.id)))
            .role("group")
            .label(label)
            .gap(8.0)
            .center_y()
            .padding(8.0)
            .w_full()
            .radius(k.radius.sm)
            .fill(k.c.layer_01)
            .border(1.0, k.c.border_weak)
            .child(crate::flow::glyph::glyph(&slice.state, 14.0, k))
            .child(
                text(slice.id.clone())
                    .font(k.ty.mono)
                    .color(k.c.text_base)
                    .truncate()
                    .grow(1.0)
                    .min_w(0.0),
            )
            .children(slice.name.as_ref().map(|name| {
                text(name.clone())
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_faint)
                    .truncate()
            }))
    }))
}

fn rounds_work(rows: &[inspector::RoundRow], k: &Kit) -> El {
    if rows.is_empty() {
        return quiet("No rounds recorded yet.", k);
    }
    col().gap(6.0).w_full().children(rows.iter().map(|round| {
        let words = match round.of {
            Some(of) => format!("Round {} of {of}", round.round),
            None => format!("Round {}", round.round),
        };
        row()
            .key(format!("round-{}", round.round))
            .role("group")
            .label(words.clone())
            .gap(8.0)
            .center_y()
            .padding(8.0)
            .w_full()
            .radius(k.radius.sm)
            .fill(k.c.layer_01)
            .border(1.0, k.c.border_weak)
            .child(crate::flow::glyph::glyph(&round.state, 14.0, k))
            .child(
                text(words)
                    .font(k.ty.text_small_medium)
                    .color(k.c.text_base)
                    .grow(1.0)
                    .min_w(0.0),
            )
            .child(
                text(match round.seconds {
                    Some(seconds) => format!(
                        "{} checks · {}",
                        round.checks,
                        model::duration(seconds * 1000.0)
                    ),
                    None => format!("{} checks", round.checks),
                })
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint),
            )
    }))
}

fn outputs_work(rows: &[inspector::OutputRow], k: &Kit) -> El {
    if rows.is_empty() {
        return quiet("No outputs recorded yet.", k);
    }
    col().gap(6.0).w_full().children(rows.iter().map(|out| {
        let state = crate::flow::written(&match out.state {
            GlyphState::Done => collie_desktop_protocol::generated::OutputState::Recorded,
            GlyphState::Failed => collie_desktop_protocol::generated::OutputState::Missing,
            _ => collie_desktop_protocol::generated::OutputState::Unreadable,
        });
        row()
            .key(format!("output-{}", slug(&out.name)))
            .role("group")
            .label(format!("{}: {state}", out.name))
            .gap(8.0)
            .center_y()
            .padding(8.0)
            .w_full()
            .radius(k.radius.sm)
            .fill(k.c.layer_01)
            .border(1.0, k.c.border_weak)
            .child(crate::flow::glyph::glyph(&out.state, 14.0, k))
            .child(
                col()
                    .gap(1.0)
                    .grow(1.0)
                    .min_w(0.0)
                    .child(
                        text(out.name.clone())
                            .font(k.ty.mono)
                            .color(k.c.text_base)
                            .truncate(),
                    )
                    .children((!out.detail.trim().is_empty()).then(|| {
                        text(out.detail.clone())
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_faint)
                            .wrap()
                            .w_full()
                    })),
            )
    }))
}

fn why_work(steering: &inspector::Steering, k: &Kit) -> El {
    col()
        .gap(6.0)
        .w_full()
        .child(heading("Why it failed", k))
        .child(
            col()
                .w_full()
                .padding(12.0)
                .radius(k.radius.md)
                .fill(k.c.danger.bg)
                .border(1.0, k.c.danger.border)
                .child(mono(&steering.retry_text, "inspector-why", k)),
        )
}

fn child_inspector_view(app: &App, target: &model::Target, width: f32, k: &Kit) -> Option<El> {
    let map = app.flow.as_ref()?;
    let record = app.record.open.as_ref()?;
    let graph = model::graph(&map.flow, &record.run);
    let projection = app.child_projection()?;
    let part = projection.part;
    let child = &projection.work;
    let change = child.change.clone();
    let node = child.node.clone();
    let run = child.run.clone();
    let selected_micro = match target {
        model::Target::Change { micro, .. } => micro.as_deref(),
        model::Target::Step(_) => None,
    };
    let mut crumbs = row()
        .key("inspector-crumbs")
        .gap(4.0)
        .center_y()
        .flex_wrap()
        .w_full();
    for (at, crumb) in model::crumbs(&graph, target).into_iter().enumerate() {
        if at > 0 {
            crumbs = crumbs.child(text("›").font(k.ty.text_xsmall).color(k.c.text_faint));
        }
        match crumb.to {
            Some(to) => {
                crumbs = crumbs.child(
                    Button::new(crumb.label)
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(move |app: &mut App| app.select(to.clone()))
                        .build(k)
                        .key(format!("inspector-crumb-{at}")),
                );
            }
            None => {
                crumbs = crumbs.child(
                    text(crumb.label)
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_muted),
                );
            }
        }
    }
    let colors = crate::flow::glyph::colors(change.shown, k);
    let mut meta_rows = Vec::new();
    if let Some(branch) = &change.branch {
        meta_rows.push(
            text(branch.clone())
                .font(k.ty.mono)
                .color(k.c.text_muted)
                .wrap()
                .w_full(),
        );
    }
    if let Some(model) = &change.model {
        meta_rows.push(
            text(model.clone())
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted)
                .wrap()
                .w_full(),
        );
    }
    if let Some(heartbeat) = &change.heartbeat {
        meta_rows.push(
            text(heartbeat.clone())
                .font(k.ty.text_xsmall)
                .color(colors.fg)
                .wrap()
                .w_full(),
        );
    }
    if let Some(attention) = &change.attention {
        meta_rows.push(
            text(attention.clone())
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted)
                .wrap()
                .w_full(),
        );
    }
    if let Some(mr) = &change.mr {
        meta_rows.push(
            text(format!("MR {} {}", mr.id, mr_state_word(mr)))
                .font(k.ty.mono)
                .color(k.c.success.fg)
                .wrap()
                .w_full(),
        );
    }
    let meta = (!meta_rows.is_empty()).then(|| {
        col()
            .key("inspector-meta")
            .gap(2.0)
            .w_full()
            .children(meta_rows)
    });
    let title = row()
        .gap(10.0)
        .center_y()
        .w_full()
        .child(crate::flow::glyph::mark(change.shown, 18.0, k))
        .child(
            col()
                .gap(1.0)
                .grow(1.0)
                .min_w(0.0)
                .child(
                    text(change.name.clone())
                        .key("inspector-title")
                        .font(k.ty.body_medium)
                        .color(k.c.text_strong)
                        .truncate(),
                )
                .child(
                    text(format!(
                        "Change run · {}",
                        crate::flow::glyph::word(change.shown)
                    ))
                    .key("inspector-status")
                    .font(k.ty.text_xsmall)
                    .color(colors.fg),
                ),
        );
    let micros = (!change.steps.is_empty()).then(|| {
        col()
            .key("inspector-micro-steps")
            .gap(4.0)
            .w_full()
            .children(change.steps.iter().map(|step| {
                let chosen = selected_micro == Some(step.id.as_str());
                let spot = match target {
                    model::Target::Change { step: phase, .. } => phase.clone(),
                    model::Target::Step(_) => return rune::el(),
                };
                let entry = change.entry.clone();
                let id = step.id.clone();
                let step_colors = crate::flow::glyph::colors(step.shown, k);
                row()
                    .key(format!("inspector-micro-{}", step.id))
                    .gap(6.0)
                    .center_y()
                    .w_full()
                    .padding(6.0)
                    .radius(k.radius.sm)
                    .fill(if chosen { k.c.layer_03 } else { k.c.layer_01 })
                    .border(
                        1.0,
                        if chosen {
                            k.c.border_strong
                        } else {
                            k.c.border_weak
                        },
                    )
                    .on_press(move |app: &mut App| {
                        app.select(model::Target::Change {
                            step: spot.clone(),
                            entry: entry.clone(),
                            micro: Some(id.clone()),
                        })
                    })
                    .child(crate::flow::glyph::mark(step.shown, 12.0, k))
                    .child(
                        text(step.label.clone())
                            .font(k.ty.text_xsmall)
                            .color(step_colors.fg)
                            .grow(1.0)
                            .min_w(0.0),
                    )
                    .child(
                        text(crate::flow::glyph::word(step.shown))
                            .font(k.ty.text_xsmall)
                            .color(step_colors.fg),
                    )
            }))
    });
    let acting = app.record_archived().is_none() && app.flow_return.is_none();
    let writable = acting && app.record_live();
    let now = app.board.now();
    let live = run
        .as_deref()
        .is_some_and(|run| app.flow_agent(&node, run).is_some());
    let can_tell = writable && live;
    let steering = inspector::step_steering(&node);
    let found = inspector::facts_of(&node, |iso| when_of(iso, now));
    let actions = child
        .lane
        .filter(|_| writable)
        .map(|lane| {
            let mut all = step_actions(&node, lane, app.record_live());
            all.extend(lane_actions(lane, app.record_live()));
            all
        })
        .unwrap_or_default();
    let action_row = (!actions.is_empty()).then(|| {
        row().key("step-actions").gap(6.0).flex_wrap().children(
            actions
                .iter()
                .map(|a| action_button(a, format!("action-{}", slug(&a.label)), k)),
        )
    });
    let attachable = writable
        && child.detail.is_some()
        && run
            .as_deref()
            .is_some_and(|run| app.revision_of_run(run).is_some());
    let notes = run
        .as_deref()
        .and_then(|run| notes_section(&steering.notes, run, &node.id, writable, attachable, k));
    let facts_el = (!found.is_empty()).then(|| {
        facts(found.iter().map(|f| fact(&f.label, f.value.clone(), k))).key("inspector-facts")
    });
    let pause = steering.pause.clone().map(|p| quiet(p, k));
    let purpose = (!node.description.trim().is_empty()).then(|| {
        text(node.description.trim().to_string())
            .key("inspector-purpose")
            .font(k.ty.text_small)
            .color(k.c.text_base)
            .wrap()
            .w_full()
    });
    let context = col()
        .key("inspector-context")
        .gap(10.0)
        .w_full()
        .child(crumbs)
        .child(title)
        .children(purpose)
        .child(
            text(format!(
                "Run {} · {}",
                child
                    .detail
                    .map(|d| d.id.as_str())
                    .or(run.as_deref())
                    .unwrap_or(change.name.as_str()),
                inspector::status_of(&node, None)
                    .unwrap_or_else(|| { crate::flow::written(&node.state).replace('-', " ") })
            ))
            .key("inspector-child-detail")
            .font(k.ty.text_xsmall)
            .color(k.c.text_muted),
        )
        .children(meta)
        .children(micros)
        .children(
            run.as_deref()
                .and_then(|run| decision_card(record, &node, run, writable, k)),
        )
        .children(can_tell.then(|| tell_controls(record, k)))
        .children(acting.then(|| discuss_control(k)))
        .children(action_row)
        .children(notes)
        .children(facts_el.map(|f| col().gap(14.0).w_full().child(rule_line(k)).child(f)))
        .children(pause);

    let part_work = match part {
        Part::Terminal if live && inspector::at_work(&node) => step_terminal(app, record, k),
        Part::Terminal => step_finished(&node, k),
        Part::Log => log_work(&projection.log, &node, k),
        Part::Checks => checks_work(&projection.checks, run.as_deref(), record, k),
        Part::Slices => slices_work(&projection.slices, k),
        Part::Rounds => rounds_work(&projection.rounds, k),
        Part::Outputs => outputs_work(&projection.outputs, k),
        Part::Why => why_work(&steering, k),
        Part::Evidence if !projection.checks.is_empty() => {
            checks_work(&projection.checks, run.as_deref(), record, k)
        }
        Part::Decision if record.form.is_none() => {
            quiet("It waits for an answer: press Answer or Review.", k)
        }
        Part::Decision => rune::el(),
        _ => quiet(inspector::quiet_work(&node), k),
    };
    let part_work = if part == Part::Terminal && live && inspector::at_work(&node) {
        part_work
    } else {
        scrolled("inspector-content", part_work).scroll(ScrollSpec {
            stick_bottom: part == Part::Log,
        })
    };
    let form = form_view(app, record, k);
    let tabs = part_tabs(&projection.parts, part, k);
    let work = col()
        .key("inspector-work")
        .role("region")
        .label("Change run work")
        .gap(12.0)
        .grow(1.0)
        .min_h(0.0)
        .min_w(0.0)
        .children(form)
        .children(tabs.map(|tabs| row().child(tabs)))
        .child(part_work);
    let context_scroll = col()
        .key("inspector-context-scroll")
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(context);
    let beside = width >= SIDE_BY_SIDE;
    let context_w = (width * 0.38).clamp(220.0, CONTEXT_W);
    let body = if beside {
        row()
            .gap(24.0)
            .grow(1.0)
            .min_h(0.0)
            .w_full()
            .child(context_scroll.w(context_w))
            .child(rune::el().w(1.0).fill(k.c.border_weak).a11y_hidden())
            .child(work)
    } else {
        col()
            .gap(16.0)
            .grow(1.0)
            .min_h(0.0)
            .w_full()
            .child(
                context_scroll
                    .w_full()
                    .shrink()
                    .max_h(record.flow_height * 0.25),
            )
            .child(work)
    };
    Some(
        panel(k)
            .key("inspector")
            .grow(1.0)
            .min_h(0.0)
            .role("group")
            .label(format!("Change run {}", change.name))
            .child(body),
    )
}

fn rule_line(k: &Kit) -> El {
    rune::el()
        .h(1.0)
        .w_full()
        .fill(k.c.border_weak)
        .a11y_hidden()
}

fn inspector_view(app: &App, record: &Record, width: f32, k: &Kit) -> Option<El> {
    if let Some(target @ model::Target::Change { .. }) = app.flow_target() {
        return child_inspector_view(app, &target, width, k);
    }
    let super::StepWork {
        spot,
        parent,
        node,
        lane,
        live,
        log,
        proofs,
        parts,
        part,
    } = app.step_work()?;
    if parent.kind == NodeKind::Workflow
        && let Some(map) = &app.flow
    {
        let graph = model::graph(&map.flow, &record.run);
        if let Some(phase) = graph
            .phases
            .iter()
            .find(|phase| phase.spot == spot && !phase.waves.is_empty())
        {
            return Some(orchestrator_inspector_view(
                app, record, parent, &node, lane, phase, k,
            ));
        }
    }
    let live = live && app.flow_return.is_none();
    let steering = inspector::step_steering(&node);
    let part_tabs = part_tabs(&parts, part, k);
    let slices = inspector::slices_of(&proofs);
    let rounds = inspector::rounds_of(&proofs);
    let outputs = inspector::outputs_of(record.detail(), &node.id, None);
    let work = match part {
        Part::Terminal if live && inspector::at_work(&node) => step_terminal(app, record, k),
        Part::Terminal => step_finished(&node, k),
        Part::Log => log_work(&log, &node, k),
        Part::Checks => checks_work(&proofs, None, record, k),
        Part::Slices => slices_work(&slices, k),
        Part::Rounds => rounds_work(&rounds, k),
        Part::Outputs => outputs_work(&outputs, k),
        Part::Evidence if !proofs.is_empty() => checks_work(&proofs, None, record, k),
        Part::Why => why_work(&steering, k),
        Part::Decision if record.form.is_none() => {
            quiet("It waits for an answer: press Answer or Review.", k)
        }
        Part::Decision => rune::el(),
        _ => quiet(inspector::quiet_work(&node), k),
    };
    let work = if part == Part::Terminal && live && inspector::at_work(&node) {
        work
    } else {
        scrolled("inspector-content", work).scroll(ScrollSpec {
            stick_bottom: part == Part::Log,
        })
    };
    let form = form_view(app, record, k);
    let work = col()
        .key("inspector-work")
        .role("region")
        .label("Step work")
        .gap(12.0)
        .grow(1.0)
        .min_h(0.0)
        .min_w(0.0)
        .children(form)
        .children(part_tabs.map(|tabs| row().child(tabs)))
        .child(work);
    let context = col()
        .key("inspector-context-scroll")
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(step_context(
            app, record, &spot, parent, &node, lane, true, k,
        ));
    let beside = width >= SIDE_BY_SIDE;
    let context_w = (width * 0.38).clamp(220.0, CONTEXT_W);
    let body = if beside {
        row()
            .gap(24.0)
            .grow(1.0)
            .min_h(0.0)
            .w_full()
            .child(context.w(context_w))
            .child(rune::el().w(1.0).fill(k.c.border_weak).a11y_hidden())
            .child(work)
    } else {
        col()
            .gap(16.0)
            .grow(1.0)
            .min_h(0.0)
            .w_full()
            .child(context.w_full().shrink().max_h(record.flow_height * 0.25))
            .child(work)
    };
    Some(
        panel(k)
            .key("inspector")
            .grow(1.0)
            .min_h(0.0)
            .role("group")
            .label(format!("Step {}", node.title))
            .child(body),
    )
}

pub(super) fn form_view(app: &App, record: &Record, k: &Kit) -> Option<El> {
    let form = record
        .form
        .as_ref()
        .filter(|_| app.record_archived().is_none() && app.record_live())?;
    let cancel = Button::new("Cancel")
        .variant(ButtonVariant::Ghost)
        .on_press(|app: &mut App| {
            if let Some(record) = &mut app.record.open {
                record.form = None;
            }
        })
        .build(k)
        .key("form-cancel");
    let body = match form {
        Form::Text {
            title, edit, retry, ..
        } => {
            let send = if retry.is_some() {
                "Send and retry"
            } else {
                "Send"
            };
            col()
                .gap(8.0)
                .child(
                    text(title.clone())
                        .font(k.ty.ui_medium)
                        .color(k.c.text_strong),
                )
                .child(
                    TextArea::new(edit)
                        .width(None)
                        .placeholder("Say what you want")
                        .label(title.clone())
                        .auto_grow(4, 10)
                        .on_edit(|app: &mut App| {
                            match app.record.open.as_mut().and_then(|r| r.form.as_mut()) {
                                Some(Form::Text { edit, .. }) => edit,
                                _ => unreachable!("a text form is open"),
                            }
                        })
                        .build(k)
                        .key("form-text"),
                )
                .child(
                    row()
                        .gap(8.0)
                        .child(
                            Button::new(send)
                                .variant(ButtonVariant::Submit)
                                .on_press(|app: &mut App| app.send_form(None))
                                .build(k)
                                .key("form-send"),
                        )
                        .child(cancel),
                )
        }
        // Every question answered, or gone from the board: the form is done.
        Form::Answer { questions, .. } => {
            answer_form(app, record, questions, app.question_shown()?, cancel, k)
        }
        Form::Offer {
            offer,
            fields,
            change,
            ..
        } => {
            let at = change
                .as_ref()
                .map(|change| (change, super::act::moved_from(record, change)));
            let warning = offer
                .as_ref()
                .filter(|o| o.ships == Some(Ships::Release))
                .and_then(|_| release_warning(record));
            offer_form(offer.as_ref(), fields, at, warning, cancel, k)
        }
        Form::Supersede {
            n,
            state,
            later,
            picked,
            ..
        } => supersede_form(*n, state, later, *picked, cancel, k),
        Form::TakeOver {
            n, state, offer, ..
        } => take_over_form(*n, state, offer, cancel, k),
        Form::Proposal { proposal, .. } => col().gap(8.0).child(markdown(&proposal.text, k)).child(
            row()
                .gap(8.0)
                .child(
                    Button::new("Confirm")
                        .variant(ButtonVariant::Submit)
                        .on_press(|app: &mut App| app.send_form(Some("confirm".into())))
                        .build(k)
                        .key("form-confirm"),
                )
                .child(
                    Button::new("Decline")
                        .variant(ButtonVariant::Outline)
                        .on_press(|app: &mut App| app.send_form(Some("decline".into())))
                        .build(k)
                        .key("form-decline"),
                )
                .child(cancel),
        ),
    };
    let form = col()
        .key("flow-form-scroll")
        .w_full()
        .min_h(0.0)
        .shrink()
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .scroll_anchor()
        .scroll_edge_fade(16.0)
        .child(
            panel(k)
                .key("flow-form")
                .role("group")
                .label("Action")
                .child(body),
        );
    Some(collie_desktop_chat::glide::smooth::<App>(
        form,
        "flow-form-scroll",
    ))
}

fn form_title(said: String, k: &Kit) -> El {
    text(said).font(k.ty.ui_medium).color(k.c.text_strong)
}

fn form_words(said: String, k: &Kit) -> El {
    text(said)
        .font(k.ty.text_small)
        .color(k.c.text_base)
        .wrap()
        .min_w(0.0)
}

fn supersede_form(
    n: usize,
    state: &str,
    later: &[super::runs::Later],
    picked: usize,
    cancel: El,
    k: &Kit,
) -> El {
    let picks = col()
        .key("supersede-picks")
        .role("radiogroup")
        .label("Superseded by")
        .focus_group()
        .gap(6.0)
        .w_full()
        .children(later.iter().enumerate().map(|(at, one)| {
            rune_kit::RadioItem::new(one.said.clone(), at == picked)
                .on_select(move |app: &mut App| {
                    if let Some(Form::Supersede { picked, .. }) =
                        app.record.open.as_mut().and_then(|r| r.form.as_mut())
                    {
                        *picked = at;
                    }
                })
                .build(k)
                .key(format!("supersede-pick-{}", one.run))
        }));
    col()
        .gap(8.0)
        .child(form_title(format!("Mark Run {n} superseded"), k))
        .child(form_words(
            format!(
                "A Disposition sits beside a Run's status, never over it: Run {n} stays {state}. \
                 What it owes moves to the Run picked."
            ),
            k,
        ))
        .child(picks)
        .child(
            row()
                .gap(8.0)
                .child(
                    Button::new(format!("Mark Run {n} superseded"))
                        .variant(ButtonVariant::Submit)
                        .on_press(|app: &mut App| app.send_form(None))
                        .build(k)
                        .key("supersede-confirm"),
                )
                .child(cancel),
        )
}

fn take_over_form(
    n: usize,
    state: &str,
    offer: &collie_desktop_protocol::generated::Offer,
    cancel: El,
    k: &Kit,
) -> El {
    let start = offer.unavailable.is_none().then(|| {
        Button::new("Start it and take over")
            .variant(ButtonVariant::Submit)
            .on_press(|app: &mut App| app.send_form(None))
            .build(k)
            .key("take-over-confirm")
    });
    col()
        .gap(8.0)
        .child(form_title("Take over in a new Run".into(), k))
        .child(form_words(
            format!(
                "{} starts a new Run on Run {n}'s work, its branch and merge request, and marks \
                 Run {n} superseded by it. Run {n} stays {state}.",
                offer.title
            ),
            k,
        ))
        .children(
            offer
                .unavailable
                .clone()
                .map(|why| form_words(why, k).key("take-over-unavailable")),
        )
        .child(row().gap(8.0).children(start).child(cancel))
}

fn offer_form(
    offer: Option<&collie_desktop_protocol::generated::OffersSuccessItem>,
    fields: &[crate::board::offer_form::OfferEntry],
    at: Option<(&super::review::Change, Option<String>)>,
    warning: Option<String>,
    cancel: El,
    k: &Kit,
) -> El {
    let moved = at.as_ref().is_some_and(|(_, now)| now.is_some());
    let at = at.map(|(change, now)| {
        let said = match &now {
            Some(now) => format!(
                "{} is at {} now, not at {} as reviewed. Read the change again first.",
                change.label,
                now.get(..7).unwrap_or(now),
                change.head.get(..7).unwrap_or(&change.head)
            ),
            None => format!("For {}, the head shown here.", change.said()),
        };
        text(said)
            .key("offer-head")
            .role("status")
            .font(k.ty.text_xsmall)
            .color(if now.is_some() {
                k.c.warning.fg
            } else {
                k.c.text_muted
            })
            .wrap()
            .w_full()
    });
    let Some(offer) = offer else {
        return col()
            .gap(12.0)
            .child(quiet("Asking the Run what it offers…", k).key("offer-reading"))
            .child(row().child(cancel));
    };
    col()
        .key("offer")
        .gap(12.0)
        .w_full()
        .child(
            col()
                .gap(2.0)
                .child(
                    text(offer.title.clone())
                        .key("offer-title")
                        .role("heading")
                        .font(k.ty.ui_medium)
                        .color(k.c.text_strong),
                )
                .child(quiet(format!("Starts {}", offer.workflow), k)),
        )
        .children(offer.unavailable.clone().map(|why| {
            text(why)
                .key("offer-unavailable")
                .role("status")
                .font(k.ty.text_xsmall)
                .color(k.c.warning.fg)
                .wrap()
                .w_full()
        }))
        .children(at)
        .children(warning.map(|warning| {
            text(warning.clone())
                .key("offer-warning")
                .role("status")
                .label(warning)
                .font(k.ty.ui)
                .color(k.c.warning.fg)
                .wrap()
                .w_full()
        }))
        .children(offer.confirm.clone().map(|confirm| {
            text(confirm)
                .key("offer-confirm")
                .font(k.ty.ui)
                .color(k.c.text_base)
                .wrap()
                .w_full()
        }))
        .children(crate::board::offer_form::controls(
            fields,
            offer_entries,
            App::make_offer_in_record,
            "offer-field-",
            k,
        ))
        .child(
            row()
                .gap(8.0)
                .child(
                    Button::new(offer.title.clone())
                        .variant(ButtonVariant::Submit)
                        .disabled(offer.unavailable.is_some() || moved)
                        .on_press(|app: &mut App| app.make_offer_in_record())
                        .build(k)
                        .key("offer-start"),
                )
                .child(cancel),
        )
}

/// The criteria no human ticked and the Checks not proved, which Release warns of.
fn release_warning(record: &Record) -> Option<String> {
    let criteria = match &record.context {
        Some(Ok(Some(context))) => {
            super::review::unticked(context.criteria.as_deref().unwrap_or_default())
        }
        _ => Vec::new(),
    };
    let checks = record
        .detail()
        .map(|d| super::review::unproved(&d.verifications))
        .unwrap_or_default();
    super::review::release_warning(&criteria, &checks)
}

fn offer_entries(app: &mut App) -> &mut Vec<crate::board::offer_form::OfferEntry> {
    match app.record.open.as_mut().and_then(|r| r.form.as_mut()) {
        Some(Form::Offer { fields, .. }) => fields,
        _ => unreachable!("an offer form is open"),
    }
}

fn edit_of(app: &mut App) -> &mut rune::edit::TextEdit {
    match app.record.open.as_mut().and_then(|r| r.form.as_mut()) {
        Some(Form::Answer { questions, at, .. }) => &mut questions[*at].edit,
        _ => unreachable!("an answer form is open"),
    }
}

fn steer_of(app: &mut App) -> &mut rune::edit::TextEdit {
    let shown = app.question_shown().unwrap_or_default();
    match app.record.open.as_mut().and_then(|r| r.form.as_mut()) {
        Some(Form::Answer { questions, .. }) => &mut questions[shown].steer,
        _ => unreachable!("an answer form is open"),
    }
}

fn answer_form(
    app: &App,
    record: &Record,
    questions: &[super::Asked],
    at: usize,
    cancel: El,
    k: &Kit,
) -> El {
    let Some(one) = questions.get(at) else {
        return col();
    };
    let n = questions.len();
    let left = (0..n).filter(|i| !app.question_settled(*i)).count();
    let step = row()
        .key("question-step")
        .gap(4.0)
        .center_y()
        .w_full()
        .child(
            text(if n > 1 {
                format!("Question {} of {n}", at + 1)
            } else {
                "Question".into()
            })
            .key("question-count")
            .role("status")
            .font(k.ty.text_xsmall_medium)
            .color(k.c.warning.fg),
        )
        .children((n > 1).then(|| {
            text(format!(" · {left} still open"))
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted)
                .grow(1.0)
        }))
        .children((n > 1).then(|| {
            row()
                .gap(2.0)
                .child(
                    IconButton::new(&icons::BACK)
                        .label("Previous question")
                        .disabled(at == 0)
                        .on_press(move |app: &mut App| app.show_question(at.saturating_sub(1)))
                        .build(k)
                        .key("question-back"),
                )
                .child(
                    IconButton::new(&icons::FORWARD)
                        .label("Next question")
                        .disabled(at + 1 >= n)
                        .on_press(move |app: &mut App| app.show_question(at + 1))
                        .build(k)
                        .key("question-next"),
                )
        }));
    let asked = col()
        .key(format!("question-{}", one.id))
        .gap(12.0)
        .w_full()
        .child(step)
        .child(markdown(&one.asked, k));
    if let Some(question) = &one.board {
        let view = app.questionnaire_of(&record.installation, question).view();
        return board_question(asked, &view, one, left, cancel, k);
    }
    if let Some(sent) = &one.sent {
        return asked.child(
            row()
                .key("question-sent")
                .role("status")
                .gap(8.0)
                .center_y()
                .child(crate::flow::glyph::glyph(
                    &collie_desktop_protocol::generated::GlyphState::Done,
                    14.0,
                    k,
                ))
                .child(
                    text(format!("Answered: {sent}"))
                        .font(k.ty.text_small)
                        .color(k.c.text_base)
                        .wrap()
                        .grow(1.0)
                        .min_w(0.0),
                ),
        );
    }
    let options = (!one.options.is_empty()).then(|| {
        col()
            .key("question-options")
            .role("radiogroup")
            .label(one.asked.clone())
            .focus_group()
            .gap(10.0)
            .w_full()
            .children(one.options.iter().map(|option| {
                let id = option.id.clone();
                let chosen = one.picked.as_deref() == Some(option.id.as_str());
                let mut said = option.title.clone();
                if option.recommended == Some(true) {
                    said.push_str(" · Recommended");
                }
                let mut item =
                    rune_kit::RadioItem::new(said, chosen).on_select(move |app: &mut App| {
                        if let Some(Form::Answer { questions, at, .. }) =
                            app.record.open.as_mut().and_then(|r| r.form.as_mut())
                        {
                            questions[*at].picked = Some(id.clone());
                            questions[*at].edit = rune::edit::TextEdit::default();
                        }
                    });
                if let Some(about) = option.subtitle.clone().or(option.detail.clone()) {
                    item = item.description(about);
                }
                item.build(k).key(format!("option-{}", option.id))
            }))
    });
    let ready = one.picked.is_some() || !one.edit.text.trim().is_empty();
    asked
        .children(options)
        .child(
            TextInput::new(&one.edit)
                .width(None)
                .placeholder(if one.options.is_empty() {
                    "Your answer"
                } else {
                    "Or answer in your own words"
                })
                .label("Answer in your own words")
                .on_edit(edit_of)
                .build(k)
                .key("form-answer-text"),
        )
        .child(
            row()
                .gap(8.0)
                .child(
                    Button::new(if left > 1 {
                        "Answer and next"
                    } else {
                        "Answer"
                    })
                    .variant(ButtonVariant::Submit)
                    .disabled(!ready)
                    .on_press(|app: &mut App| app.answer_in_record())
                    .build(k)
                    .key("form-send"),
                )
                .child(cancel),
        )
}

/// A question the board has, as its questionnaire has it: its options and Hold the Run, or a
/// value typed; the words for the agent instead; and how the last send went.
fn board_question(
    asked: El,
    view: &crate::board::questionnaire::QuestionnaireView,
    one: &super::Asked,
    left: usize,
    cancel: El,
    k: &Kit,
) -> El {
    use crate::board::questionnaire::HOLD;
    let open = !view.sending && !view.settled;
    let shortfall = view
        .shortfall
        .clone()
        .map(|said| quiet(said, k).key("question-shortfall"));
    let options = (!view.words).then(|| {
        col()
            .key("question-options")
            .role("radiogroup")
            .label(view.text.clone())
            .focus_group()
            .gap(10.0)
            .w_full()
            .children(view.rows.iter().map(|(row, checked)| {
                let id = row.id.clone();
                let mut said = row.title.clone();
                if row.recommended {
                    said.push_str(" · Recommended");
                }
                let mut item = rune_kit::RadioItem::new(said, *checked)
                    .disabled(row.disabled || !open)
                    .on_select(move |app: &mut App| app.pick_in_record(id.clone()));
                if let Some(about) = row
                    .why
                    .clone()
                    .filter(|_| row.disabled)
                    .or(row.detail.clone())
                {
                    item = item.description(about);
                }
                let key = if row.id == HOLD {
                    "option-hold".to_string()
                } else {
                    format!("option-{}", row.id)
                };
                item.build(k).key(key)
            }))
    });
    let typed = view.words.then(|| {
        TextInput::new(&one.edit)
            .width(None)
            .placeholder("Your answer")
            .label("Your answer")
            .disabled(!open)
            .on_edit(edit_of)
            .on_submit(|app: &mut App, _: &mut Tx| app.answer_in_record())
            .build(k)
            .key("form-answer-text")
    });
    let ready = open
        && if view.words {
            !one.edit.text.trim().is_empty()
        } else {
            view.submit
        };
    let held = view
        .rows
        .iter()
        .any(|(row, checked)| *checked && row.id == HOLD);
    let answer = row()
        .gap(8.0)
        .child(
            Button::new(if held {
                "Hold the Run"
            } else if left > 1 {
                "Answer and next"
            } else {
                "Answer"
            })
            .variant(ButtonVariant::Submit)
            .disabled(!ready)
            .on_press(|app: &mut App| app.answer_in_record())
            .build(k)
            .key("form-send"),
        )
        .child(cancel);
    let steer_ready = !view.steer_disabled && !view.sending && !view.settled;
    let words = !one.steer.text.trim().is_empty();
    // A steer that failed keeps its words in the questionnaire; Send tries them again.
    let again = !words && view.steer_send;
    let steering = col()
        .key("form-steer")
        .gap(6.0)
        .w_full()
        .child(
            text("Or tell the agent instead")
                .font(k.ty.text_xsmall_medium)
                .color(k.c.text_muted),
        )
        .child(
            row()
                .gap(8.0)
                .center_y()
                .w_full()
                .flex_wrap()
                .child(
                    TextInput::new(&one.steer)
                        .width(None)
                        .placeholder("What should it do?")
                        .label("Words for the agent instead of an answer")
                        .disabled(!steer_ready)
                        .on_edit(steer_of)
                        .on_submit(|app: &mut App, _: &mut Tx| app.steer_in_record())
                        .build(k)
                        .key("form-steer-text")
                        .grow(1.0)
                        // WARNING: below this its send button wraps under it, leaving room to type.
                        .min_w(200.0),
                )
                .child(
                    Button::new(if again {
                        "Try again".to_string()
                    } else {
                        view.steer_label.clone()
                    })
                    .variant(ButtonVariant::Outline)
                    .disabled(!steer_ready || !(words || again))
                    .on_press(|app: &mut App| app.steer_in_record())
                    .build(k)
                    .key("form-steer-send"),
                ),
        )
        .children(
            view.steer_why
                .clone()
                .filter(|_| view.steer_disabled)
                .map(|why| quiet(why, k).key("form-steer-why")),
        );
    let status = view.status.clone().map(|said| {
        text(said)
            .key("form-status")
            .role("status")
            .live_region(rune::LiveRegion::Polite)
            .font(k.ty.text_small)
            .color(k.c.text_base)
            .wrap()
            .w_full()
    });
    asked
        .children(shortfall)
        .children(options)
        .children(typed)
        .child(answer)
        .children(status)
        .child(steering)
}

pub(super) fn summary_tab(app: &App, record: &Record, k: &Kit) -> El {
    let Some(detail) = record.detail() else {
        return unread(record, "Reading the record…", k);
    };
    let sections = tabs::summary_of(detail).into_iter().map(|one| match one {
        SummarySection::Status(status) => section(
            "summary-status",
            "Status",
            k,
            [text(status)
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .wrap()
                .w_full()],
        ),
        SummarySection::Attention {
            category,
            explanation,
        } => {
            let said = match category {
                Category::Question => "Waiting for an answer",
                Category::Drift => "Drifting",
                Category::Completed => "Done",
                Category::Interrupted => "Interrupted",
                Category::None => "",
            };
            section("summary-attention", said, k, [markdown(&explanation, k)])
        }
        SummarySection::Outcome(outcome) => {
            let outcome = *outcome;
            let part = |label: &str, body: El| {
                col()
                    .gap(4.0)
                    .w_full()
                    .child(
                        text(label.to_string())
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_muted),
                    )
                    .child(body)
            };
            let mut said = Vec::new();
            said.extend(outcome.kind.map(|v| {
                row().child(
                    Badge::new(v)
                        .variant(rune_kit::BadgeVariant::Subtle)
                        .build(k),
                )
            }));
            said.extend(
                outcome
                    .measurement
                    .flatten()
                    .map(|v| part("Measured", markdown(&v, k))),
            );
            if !outcome.gaps.is_empty() {
                let gaps = outcome
                    .gaps
                    .iter()
                    .map(|g| format!("- {g}"))
                    .collect::<Vec<_>>();
                said.push(part("Still to prove", markdown(&gaps.join("\n"), k)));
            }
            said.extend(
                outcome
                    .obstacle
                    .map(|v| part("In its way", markdown(&v, k))),
            );
            said.extend(outcome.next.map(|v| part("Next", markdown(&v, k))));
            said.extend(
                outcome
                    .delivered
                    .map(|v| part("Delivered", markdown(&v, k))),
            );
            section("summary-outcome", "Outcome", k, said)
        }
        SummarySection::Inputs(inputs) => section(
            "summary-inputs",
            "Inputs",
            k,
            [facts(
                inputs.iter().map(|i| fact(&i.name, i.value.clone(), k)),
            )],
        ),
        SummarySection::Replies(replies) => section(
            "summary-replies",
            "Replies",
            k,
            replies
                .iter()
                .map(|r| {
                    col()
                        .gap(2.0)
                        .child(
                            text(format!("{} · {}", r.mr, when_of(&r.at, now())))
                                .font(k.ty.small)
                                .color(k.c.text_faint),
                        )
                        .child(markdown(&r.body, k))
                })
                .collect::<Vec<_>>(),
        ),
    });
    let steps = (!detail.steps.is_empty()).then(|| {
        section(
            "summary-steps",
            "Steps",
            k,
            [facts(detail.steps.iter().map(|s| {
                let took = s
                    .took
                    .clone()
                    .map(|t| format!(" · {t}"))
                    .unwrap_or_default();
                fact(
                    &s.id,
                    format!(
                        "{}{took}{}",
                        s.status,
                        if s.note.is_empty() {
                            String::new()
                        } else {
                            format!(" · {}", s.note)
                        }
                    ),
                    k,
                )
            }))],
        )
    });
    let attachments = detail
        .attachments
        .clone()
        .flatten()
        .filter(|a| !a.is_empty())
        .map(|list| {
            section(
                "summary-attachments",
                "Attachments",
                k,
                list.iter()
                    .map(|a| {
                        file_row(
                            &format!("attachment:{}", a.name),
                            &a.name,
                            a.size,
                            record,
                            k,
                        )
                    })
                    .collect::<Vec<_>>(),
            )
        });
    let _ = app;
    ruled(
        col().key("summary").max_w(READING_W).w_full(),
        sections.chain(steps).chain(attachments),
        k,
    )
}

/// A file's size as it is said.
fn size_of(bytes: i64) -> String {
    if bytes >= 1 << 20 {
        format!("{:.1} MB", bytes as f64 / (1 << 20) as f64)
    } else if bytes >= 1024 {
        format!("{} KB", bytes / 1024)
    } else {
        format!("{bytes} B")
    }
}

/// Open, which shows a file of the record in the browser.
fn open_button(item: &str, name: &str, record: &Record, k: &Kit) -> El {
    let opening = item.to_string();
    let reading = record.opening.iter().any(|one| one == item);
    Button::new(if reading { "Opening…" } else { "Open" })
        .variant(ButtonVariant::Ghost)
        .icon(&icons::OPEN_ASIDE)
        .on_press(move |app: &mut App| app.open_aside(opening.clone()))
        .build(k)
        .key(format!("open-{}", slug(item)))
        .label(format!("Open {name} in the browser"))
}

/// A file of the record with its size, and Open, which shows it in the browser.
fn file_row(item: &str, name: &str, bytes: i64, record: &Record, k: &Kit) -> El {
    row()
        .key(format!("file-{}", slug(item)))
        .gap(8.0)
        .center_y()
        .w_full()
        .child(
            text(name.to_string())
                .font(k.ty.mono)
                .color(k.c.text_base)
                .truncate()
                .grow(1.0)
                .min_w(0.0),
        )
        .child(text(size_of(bytes)).font(k.ty.small).color(k.c.text_faint))
        .child(open_button(item, name, record, k))
}

/// A kept log or note, read under its row as it is opened, and still opened in the browser.
fn text_file_row(item: &str, name: &str, bytes: i64, record: &Record, k: &Kit) -> El {
    let size = size_of(bytes);
    evidence_text(
        EvidenceRow {
            key: format!("file-{}", slug(item)),
            item: item.to_string(),
            label: format!("{name}, {size}"),
            parts: vec![
                text(name.to_string())
                    .font(k.ty.mono)
                    .color(k.c.text_base)
                    .truncate()
                    .grow(1.0)
                    .min_w(0.0),
                text(size).font(k.ty.small).color(k.c.text_faint),
            ],
            aside: Some(open_button(item, name, record, k)),
        },
        record,
        k,
    )
}

fn plan_text(record: &Record, file: &str) -> Option<Result<String, String>> {
    let detail = record.detail()?;
    let plan = detail.plan.as_ref()?;
    if file == "SPEC.md" {
        if let Some(whole) = record.items.get("plan:SPEC.md").and_then(Item::text) {
            return Some(Ok(whole));
        }
        return match &plan.spec {
            Review::Text(t) => Some(Ok(t.text.clone())),
            Review::None(none) => Some(Err(none.reason.clone())),
        };
    }
    match record.items.get(&format!("plan:{file}"))? {
        Item::Read(bytes) => Some(Ok(String::from_utf8_lossy(bytes).into_owned())),
        Item::Failed(why) => Some(Err(why.clone())),
        _ => None,
    }
}

impl App {
    /// Reads the plan file shown, and the whole spec where the record carries it cut.
    pub(super) fn read_plan_file(&mut self) {
        let Some(record) = &self.record.open else {
            return;
        };
        let file = record.plan_file.clone().unwrap_or_else(|| "SPEC.md".into());
        let cut = record
            .detail()
            .and_then(|d| d.plan.as_ref())
            .is_some_and(|p| matches!(&p.spec, Review::Text(t) if t.truncated));
        if file != "SPEC.md" || cut {
            self.read_item(&format!("plan:{file}"));
        }
    }

    /// Opens the plan reader on a file of the Task spec, or closes it back to the plan panel.
    pub fn read_spec(&mut self, file: Option<String>) {
        if let Some(record) = &mut self.record.open {
            record.spec_file = file;
        }
    }

    /// Shows the plan's files as their markdown source, or rendered, while the Task is open.
    pub fn show_plan_raw(&mut self, raw: bool) {
        if let Some(record) = &mut self.record.open {
            record.raw = raw;
            record.anchor = None;
        }
    }

    pub fn show_plan_file(&mut self, file: String) {
        if let Some(record) = &mut self.record.open {
            // A file with no stamp cannot tell a copy read earlier is stale.
            if !super::plan_stamps(record.detail()).contains_key(&file) {
                record.items.remove(&format!("plan:{file}"));
            }
            record.plan_file = Some(file);
            record.anchor = None;
        }
        self.read_plan_file();
    }

    /// Makes the comment written a draft about the span selected in a plan file.
    pub fn add_plan_comment(&mut self) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        let (Some(anchor), Some(said)) = (
            record.anchor.clone(),
            kept(record.kind, &record.comment.text),
        ) else {
            return;
        };
        self.record.made += 1;
        let draft = Draft {
            id: format!("d{}", self.record.made),
            anchor,
            kind: record.kind,
            text: said,
        };
        if let Some(task) = &record.task {
            self.record.task_of.insert(record.key(), task.clone());
        }
        let drafts = self.record.drafts.entry(record.key()).or_default();
        *drafts = add_draft(drafts, draft);
        record.comment = rune::edit::TextEdit::default();
        record.kind = Kind::Comment;
        record.anchor = None;
        self.ask_follow_up();
    }

    /// Chooses what the open comment box makes, by its place among the kinds offered.
    pub fn choose_kind(&mut self, at: usize) {
        if let Some(record) = &mut self.record.open {
            record.kind = KINDS.get(at).copied().unwrap_or_default();
            record.comment.focused = record.anchor.is_some();
        }
        if let Some(tab) = &mut self.diff {
            tab.comment.focused = tab.writing.is_some();
        }
    }

    /// A span selected in a plan file opens the comment box on it, focused, keeping what was
    /// typed. A press that selects nothing leaves the box open: pressing its own controls
    /// clears the selection first.
    pub fn choose_plan_span(&mut self, anchor: Option<Anchor>) {
        let (Some(record), Some(anchor)) = (&mut self.record.open, anchor) else {
            return;
        };
        record.anchor = Some(anchor);
        record.editing = None;
        record.comment.focused = true;
    }

    /// Closes the plan's comment box and any draft being edited, saving nothing.
    pub fn close_comment(&mut self) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        if record.anchor.is_none() && record.editing.is_none() {
            return;
        }
        record.anchor = None;
        record.editing = None;
        record.comment = rune::edit::TextEdit::default();
        record.kind = Kind::Comment;
    }

    /// Escape closes a comment box or a draft's edit; Shift and Cmd-C go to the diff, which
    /// extends a selection by a Shift-press and copies its lines.
    pub fn comment_key(&mut self, ev: &KeyEvent, tx: &mut Tx) -> bool {
        let on_diff = self.record_tab() == "diff";
        if on_diff
            && (matches!(ev.key, Key::Modifier { .. }) || ev.is_command('c'))
            && let Some(tab) = &mut self.diff
        {
            return tab.state.key(ev, tx);
        }
        if ev.key != Key::Escape {
            return false;
        }
        let editing = self
            .record
            .open
            .as_ref()
            .is_some_and(|r| r.anchor.is_some() || r.editing.is_some());
        let writing = on_diff
            && self
                .diff
                .as_ref()
                .is_some_and(|t| t.writing.is_some() || t.state.selection().is_some());
        if editing {
            self.close_comment();
        } else if writing {
            self.close_diff_comment();
        }
        // Otherwise it closes the form open on Flow, as stable's dialogs close.
        let form = !editing
            && !writing
            && self
                .record
                .open
                .as_mut()
                .and_then(|r| r.form.take())
                .is_some();
        editing || writing || form
    }

    /// Writes the composer's words into the draft being edited.
    pub fn save_draft_edit(&mut self) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        let Some(id) = record.editing.take() else {
            return;
        };
        let typed = record.comment.text.clone();
        record.comment = rune::edit::TextEdit::default();
        // Kept by whichever of the Task's Runs made it.
        let Some(drafts) = self
            .record
            .drafts
            .values_mut()
            .find(|drafts| drafts.iter().any(|d| d.id == id))
        else {
            return;
        };
        let kind = drafts
            .iter()
            .find(|d| d.id == id)
            .map(|d| d.kind)
            .unwrap_or_default();
        *drafts = match kept(kind, &typed) {
            Some(said) => edit_draft(drafts, &id, &said),
            None => remove_draft(drafts, &id),
        };
        self.refresh_annotations();
    }

    /// Opens a draft's words to edit, focused.
    pub fn edit_draft(&mut self, id: &str) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        let Some(said) = self
            .record
            .drafts
            .values()
            .flatten()
            .find(|d| d.id == id)
            .map(|d| d.text.clone())
        else {
            return;
        };
        record.anchor = None;
        record.editing = Some(id.into());
        record.comment = rune::edit::TextEdit::new(said);
        record.comment.focused = true;
    }

    pub fn remove_draft(&mut self, id: &str) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        if record.editing.as_deref() == Some(id) {
            record.editing = None;
            record.comment = rune::edit::TextEdit::default();
        }
        for drafts in self.record.drafts.values_mut() {
            *drafts = remove_draft(drafts, id);
        }
        self.refresh_annotations();
    }

    fn refresh_annotations(&mut self) {
        let Some(record) = &self.record.open else {
            return;
        };
        let drafts = self.record.notes_of(record);
        if let Some(tab) = &mut self.diff {
            tab.annotate(&drafts);
        }
    }

    /// Follows a finding to where it points: the diff's line or file, or the file read-only.
    pub fn follow(&mut self, target: Target, tx: &mut Tx) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        let paths: Option<Vec<String>> = record
            .detail()
            .and_then(|d| d.diff.as_ref())
            .map(|d| d.files.iter().map(|f| f.path.clone()).collect());
        let landing = tabs::landing_of(&target, paths.as_deref());
        let tab = landing.tab();
        match &landing {
            Landing::Source { file, .. } => {
                record.source = Some(landing.clone());
                let item = format!("file:{file}");
                self.show_tab(tab);
                self.read_item(&item);
            }
            Landing::Line { file, line } => {
                let (file, line) = (file.clone(), *line);
                self.show_tab("diff");
                self.go_to_file(&file, Some(line), tx);
            }
            Landing::File { file } => {
                let file = file.clone();
                self.show_tab("diff");
                self.go_to_file(&file, None, tx);
            }
        }
    }
}

/// What a plan file is since the latest send of comments on the plan.
fn plan_change(sent: Option<&PlanSent>, path: &str) -> Option<&'static str> {
    let sent = sent?;
    if sent.added.iter().any(|f| f == path) {
        Some("new")
    } else if sent.revised.iter().any(|f| f.file == path) {
        Some("revised")
    } else {
        sent.removed.iter().any(|f| f == path).then_some("removed")
    }
}

/// "Sent 24 Oct, 11:22 by mk · 2 files changed".
fn sent_line(sent: &PlanSent) -> String {
    let n = sent.added.len() + sent.revised.len() + sent.removed.len();
    format!(
        "Sent {} by {} · {n} {} changed",
        when_of(&sent.at, now()),
        sent.by.name,
        if n == 1 { "file" } else { "files" }
    )
}

/// A revised file's lines since the send, by section, as the Task spec's revisions say them.
fn plan_changes(change: &PlanFileChange, k: &Kit) -> El {
    let lines = change.sections.iter().flat_map(|section| {
        let heading = match section.heading.as_str() {
            "" => "(intro)".to_string(),
            said => said.to_string(),
        };
        std::iter::once((heading, k.c.text_strong))
            .chain(
                section
                    .added
                    .iter()
                    .map(|l| (format!("+ {l}"), k.c.success.fg)),
            )
            .chain(
                section
                    .removed
                    .iter()
                    .map(|l| (format!("- {l}"), k.c.danger.fg)),
            )
    });
    col()
        .key("plan-changes")
        .role("group")
        .label("What changed since sent")
        .gap(2.0)
        .w_full()
        .padding(12.0)
        .radius(k.radius.sm)
        .fill(k.c.layer_01)
        .children(lines.enumerate().map(|(at, (said, color))| {
            text(said)
                .key(format!("plan-change-{at}"))
                .font(k.ty.mono)
                .color(color)
                .wrap()
                .w_full()
        }))
        .children(change.truncated.unwrap_or(false).then(|| {
            text("Only the start of this file was compared.")
                .font(k.ty.small)
                .color(k.c.text_muted)
        }))
}

/// The rendered plan is read at most this wide.
const PLAN_W: f32 = 720.0;

fn plan_tab(app: &App, record: &Record, k: &Kit) -> El {
    match record.detail().and_then(|d| d.plan.as_ref()) {
        Some(plan) => reader(app, record, Read::Run(plan), k),
        None => unread(record, "Reading the plan…", k),
    }
}

pub(super) enum Read<'a> {
    Run(&'a Plan),
    Spec(&'a TaskContextSuccessCurrent),
}

pub(super) fn ticket_files(
    spec: &TaskContextSuccessCurrent,
) -> Vec<(String, &TaskContextSuccessCurrentTicket)> {
    let mut seen = std::collections::HashMap::<&str, usize>::new();
    spec.tickets
        .iter()
        .map(|ticket| {
            let n = seen.entry(ticket.id.as_str()).or_default();
            *n += 1;
            let path = match *n {
                1 => format!("ticket:{}", ticket.id),
                n => format!("ticket:{}-{n}", ticket.id),
            };
            (path, ticket)
        })
        .collect()
}

/// A ticket as Hand to Collie writes its file; an older host sends no text, so its criteria stand in.
fn ticket_file(ticket: &TaskContextSuccessCurrentTicket) -> String {
    let body = match &ticket.text {
        Some(text) => text.trim().to_string(),
        None => ticket
            .criteria
            .iter()
            .map(|c| format!("- [ ] {c}"))
            .collect::<Vec<_>>()
            .join("\n"),
    };
    format!("# {}: {}\n\n{body}\n", ticket.id, ticket.title)
}

pub(super) fn reader(app: &App, record: &Record, read: Read<'_>, k: &Kit) -> El {
    let (plan, spec) = match read {
        Read::Run(plan) => (Some(plan), None),
        Read::Spec(spec) => (None, Some(spec)),
    };
    let sent = plan.and_then(|plan| plan.sent.as_ref());
    let comments = spec.is_some() && app.task_chat_takes_drafts();
    let tickets = spec.map(ticket_files).unwrap_or_default();
    let file = match spec {
        Some(_) => record
            .spec_file
            .clone()
            .filter(|file| file == "SPEC.md" || tickets.iter().any(|(path, _)| path == file)),
        None => record.plan_file.clone(),
    }
    .unwrap_or_else(|| "SPEC.md".into());
    let of_spec = spec.is_some();
    let entry = |path: String, title: String, done: Option<bool>| {
        let chosen = path == file;
        let open = path.clone();
        let mark = match done {
            Some(true) => "✓ ",
            Some(false) => "○ ",
            None => "",
        };
        let change = plan_change(sent, &path);
        row()
            .key(format!("plan-file-{}", slug(&path)))
            .role("button")
            .label(match change {
                Some(change) => format!("{title}, {change}"),
                None => title.clone(),
            })
            .focusable(true)
            .gap(6.0)
            .center_y()
            .w_full()
            .px(8.0)
            .py(5.0)
            .radius(k.radius.sm)
            .fill(if chosen { k.c.layer_03 } else { k.c.layer_01 })
            .on_press(move |app: &mut App| {
                if of_spec {
                    app.read_spec(Some(open.clone()));
                } else {
                    app.show_plan_file(open.clone());
                }
            })
            .child(
                text(mark.trim().to_string())
                    .font(k.ty.small)
                    .color(k.c.text_muted)
                    .w(12.0),
            )
            .child(
                text(title)
                    .font(k.ty.small)
                    .color(if chosen {
                        k.c.text_strong
                    } else {
                        k.c.text_base
                    })
                    .truncate()
                    .grow(1.0)
                    .min_w(0.0),
            )
            .children(change.map(|change| text(change).font(k.ty.small).color(k.c.success.fg)))
            .checked(chosen)
    };
    let listed = |path: &str| {
        path == "SPEC.md"
            || plan
                .into_iter()
                .flat_map(|plan| &plan.tickets)
                .any(|t| path == format!("issues/{}", t.file))
    };
    let unlisted: Vec<String> = sent
        .into_iter()
        .flat_map(|s| s.added.iter().chain(s.revised.iter().map(|c| &c.file)))
        .filter(|path| !listed(path))
        .cloned()
        .collect();
    let removed = sent.into_iter().flat_map(|s| &s.removed).map(|path| {
        text(format!("{path} · removed"))
            .key(format!("plan-file-{}", slug(path)))
            .label(format!("{path}, removed"))
            .font(k.ty.small)
            .color(k.c.danger.fg)
            .truncate()
            .w_full()
            .px(8.0)
            .py(5.0)
    });
    let files = col()
        .key("plan-files")
        .role("group")
        .label("Plan files")
        .gap(2.0)
        .w(240.0)
        .children(plan.and_then(|plan| plan_progress(&plan.tickets)).map(|p| {
            text(p)
                .key("plan-progress")
                .font(k.ty.small)
                .color(k.c.text_muted)
        }))
        .child(entry("SPEC.md".into(), "Spec".into(), None))
        .children(
            plan.into_iter()
                .flat_map(|plan| &plan.tickets)
                .map(|t| entry(format!("issues/{}", t.file), t.title.clone(), Some(t.done))),
        )
        .children(
            tickets
                .iter()
                .map(|(path, t)| entry(path.clone(), format!("{} {}", t.id, t.title), None)),
        )
        .children(
            unlisted
                .into_iter()
                .map(|path| entry(path.clone(), path, None)),
        )
        .children(removed);
    let image = match record.items.get(&format!("plan:{file}")) {
        Some(Item::Image(image)) if plan.is_some() => Some(image),
        _ => None,
    };
    let source = match spec {
        Some(spec) if file == "SPEC.md" => Some(Ok(spec.text.clone())),
        Some(_) => tickets
            .iter()
            .find(|(path, _)| *path == file)
            .map(|(_, t)| Ok(ticket_file(t))),
        None => plan_text(record, &file),
    };
    let shown = match source {
        None if let Some(image) = image => rune::el()
            .key("plan-image")
            .role("img")
            .label(file.clone())
            .pixels_fit(image.pixels(), SurfaceFit::Fit)
            .w_full()
            .h(420.0),
        None => quiet("Reading…", k),
        Some(Err(why)) => quiet(format!("{file} could not be read: {why}"), k),
        Some(Ok(source)) if record.raw => text(source)
            .key("plan-raw")
            .font(k.ty.mono)
            .color(k.c.text_base)
            .selectable(true)
            .wrap()
            .w_full(),
        Some(Ok(source)) if spec.is_some() && !comments => Markdown::new(source)
            .selectable(true)
            .build(k)
            .w_full()
            .key("plan-text"),
        Some(Ok(source)) if spec.is_some() => {
            let at = file.clone();
            Markdown::new(source)
                .selectable(true)
                .build(k)
                .w_full()
                .key("plan-text")
                .on_selection_change(move |app: &mut App, change, _| {
                    if change.dragging() {
                        return;
                    }
                    let selected = change
                        .selection()
                        .map(|s| s.text().to_string())
                        .unwrap_or_default();
                    app.choose_plan_span(spec_anchor(&at, &selected));
                })
        }
        Some(Ok(source)) => {
            let at = file.clone();
            Markdown::new(source)
                .selectable(true)
                .build(k)
                .w_full()
                .key("plan-text")
                .on_selection_change(move |app: &mut App, change, _| {
                    if change.dragging() {
                        return;
                    }
                    let selected = change
                        .selection()
                        .map(|s| s.text().to_string())
                        .unwrap_or_default();
                    app.choose_plan_span(plan_anchor(&at, &selected, None));
                })
        }
    };
    let changes = sent
        .and_then(|s| s.revised.iter().find(|f| f.file == file))
        .map(|change| plan_changes(change, k));
    let reading = col().items_center().w_full().child(
        col()
            .gap(12.0)
            .w_full()
            .max_w(PLAN_W)
            .children(changes)
            .child(shown),
    );
    let bar = row()
        .key("plan-bar")
        .gap(12.0)
        .center_y()
        .w_full()
        .child(
            text(file.clone())
                .font(k.ty.mono)
                .color(k.c.text_muted)
                .truncate()
                .grow(1.0)
                .min_w(0.0),
        )
        .child(
            SegmentedControl::new(&["Rendered", "Raw"], Some(usize::from(record.raw)))
                .label("How the file is shown")
                .on_pick(|app: &mut App, at, _| app.show_plan_raw(at == 1))
                .build(k)
                .key("plan-shown"),
        );
    let (approve, waits) = spec.map_or((None, None), |spec| {
        super::plan::approve(app, record, spec.revision, k)
    });
    let back = spec.map(|_| {
        row().child(
            Button::new("Back to the plan")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|app: &mut App| app.read_spec(None))
                .build(k)
                .key("plan-reader-back"),
        )
    });
    let composer = record
        .anchor
        .as_ref()
        .filter(|anchor| match anchor {
            Anchor::Spec { .. } => comments,
            _ => plan.is_some(),
        })
        .filter(|_| record.editing.is_none() && !record.raw)
        .map(|anchor| plan_composer(record, anchor, k));
    let content = col()
        .gap(8.0)
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .children(sent.map(|sent| {
            text(sent_line(sent))
                .key("plan-sent")
                .role("status")
                .font(k.ty.small)
                .color(k.c.text_base)
                .w_full()
                .px(12.0)
                .py(8.0)
                .radius(k.radius.sm)
                .fill(k.c.layer_02)
        }))
        .children(back)
        .child(bar)
        .children(approve)
        .children(composer)
        .child(scrolled(
            "plan-scroll",
            col().gap(8.0).w_full().children(waits).child(reading),
        ));
    let drafts = app.record.drafts_of(record);
    let beside = record.reader_width >= READER_BESIDE_W;
    let tray = (!drafts.is_empty() && app.record_archived().is_none())
        .then(|| review_panel(app, record, &drafts, !beside, k));
    let (content, tray) = match (tray, beside) {
        (Some(tray), false) => (content.child(tray.w_full().grow(1.0)), None),
        (tray, _) => (content, tray.map(|tray| tray.w(300.0))),
    };
    row()
        .gap(16.0)
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(
            col()
                .w(240.0)
                .min_h(0.0)
                .h_full()
                .child(scrolled("plan-files-scroll", files)),
        )
        .child(content)
        .children(tray)
        .on_layout(|app: &mut App, rect: [f32; 4]| {
            if let Some(record) = &mut app.record.open
                && (record.reader_width - rect[2]).abs() > 0.5
            {
                record.reader_width = rect[2];
            }
        })
}

/// The plan reader's width from which its drafts sit beside it: its files, a readable file and
/// the drafts.
const READER_BESIDE_W: f32 = 1060.0;

/// The kinds a draft can be, in the order the comment box offers them.
pub(super) const KINDS: [Kind; 3] = [Kind::Comment, Kind::Replace, Kind::Delete];

/// What the comment box asks for a draft of `kind`: its field's placeholder and label, and
/// its save button.
pub(super) fn kind_words(kind: Kind) -> (&'static str, &'static str, &'static str) {
    match kind {
        Kind::Comment => (
            "Say what should change",
            "Comment on the selection",
            "Comment",
        ),
        Kind::Replace => (
            "What it should say instead",
            "Replace the selection with",
            "Suggest",
        ),
        Kind::Delete => (
            "Why, if you want to say",
            "Why delete the selection",
            "Mark for deletion",
        ),
    }
}

/// Comment, Suggest replacement or Delete, for the draft the box makes.
pub(super) fn kind_picker(kind: Kind, k: &Kit) -> El {
    SegmentedControl::new(
        &["Comment", "Suggest replacement", "Delete"],
        KINDS.iter().position(|one| *one == kind),
    )
    .label("Kind of draft")
    .on_pick(|app: &mut App, at, _| app.choose_kind(at))
    .build(k)
    .key("draft-kind")
}

/// The comment box on a span of a plan file: where it is, its quote, its kind, the words, save
/// and Cancel. Enter saves it and Escape closes it.
fn plan_composer(record: &Record, anchor: &Anchor, k: &Kit) -> El {
    let quote = match anchor {
        Anchor::Plan { quote, .. } | Anchor::Spec { quote, .. } => quote.trim().to_string(),
        Anchor::Diff { .. } => String::new(),
    };
    let ready = kept(record.kind, &record.comment.text).is_some();
    let (placeholder, field, save) = kind_words(record.kind);
    col()
        .key("plan-composer")
        .role("group")
        .label(anchor_said(anchor, false).replacen("On ", "Comment on ", 1))
        .gap(8.0)
        .padding(10.0)
        .w_full()
        .radius(k.radius.md)
        .fill(k.c.layer_02)
        .border(1.0, k.c.border_base)
        .child(
            text(anchor_said(anchor, false).replacen("On ", "Comment on ", 1))
                .font(k.ty.small)
                .color(k.c.text_muted),
        )
        .child(kind_picker(record.kind, k))
        .children((!quote.is_empty()).then(|| {
            row()
                .gap(8.0)
                .w_full()
                .child(rune::el().w(2.0).self_stretch().fill(k.c.border_strong))
                .child(
                    text(quote)
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .wrap()
                        .max_lines(3)
                        .grow(1.0)
                        .min_w(0.0),
                )
        }))
        .child(
            TextInput::new(&record.comment)
                .width(None)
                .placeholder(placeholder)
                .label(field)
                .on_edit(|app: &mut App| {
                    &mut app.record.open.as_mut().expect("an open record").comment
                })
                .on_submit(|app: &mut App, _| app.add_plan_comment())
                .on_key(|app: &mut App, ev: &KeyEvent, tx: &mut Tx| app.comment_key(ev, tx))
                .build(k)
                .key("plan-comment")
                .w_full(),
        )
        .child(
            row()
                .gap(8.0)
                .child(
                    Button::new(save)
                        .variant(ButtonVariant::Submit)
                        .disabled(!ready)
                        .on_press(App::add_plan_comment)
                        .build(k)
                        .key("add-plan-comment"),
                )
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .on_press(App::close_comment)
                        .build(k)
                        .key("cancel-plan-comment"),
                ),
        )
}

/// The record's width from which the drafts sit beside the tab they comment on.
pub(super) const BESIDE_W: f32 = 1100.0;

/// A tab with the Run's review comment drafts beside it, while it has any.
fn with_drafts(app: &App, record: &Record, tab: El, k: &Kit) -> El {
    let drafts = app.record.drafts_of(record);
    if drafts.is_empty() || app.record_archived().is_some() {
        return tab;
    }
    let tab = col().grow(1.0).min_w(0.0).min_h(0.0).child(tab);
    let panel = review_panel(app, record, &drafts, false, k);
    // Too narrow to keep the tab readable beside them, the drafts sit under it.
    if record.width > 0.0 && record.width < BESIDE_W {
        return col()
            .gap(12.0)
            .grow(1.0)
            .min_h(0.0)
            .w_full()
            .child(tab)
            .child(panel.w_full().h(180.0));
    }
    row()
        .gap(12.0)
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(tab)
        .child(panel.w(300.0))
}

/// The drafts, who they go to, and Send: one message, as ADR-0051 has it. `whole` scrolls all of
/// it, where it shares a column's height; otherwise only the drafts scroll.
fn review_panel(app: &App, record: &Record, drafts: &[Draft], whole: bool, k: &Kit) -> El {
    // A diff's draft is edited under its line while the Diff is shown.
    let inline = |draft: &Draft| match &draft.anchor {
        Anchor::Diff { of, .. } => {
            app.record_tab() == "diff"
                && app
                    .diff
                    .as_ref()
                    .is_some_and(|tab| tab.source.as_ref() == of.as_ref())
        }
        Anchor::Plan { .. } | Anchor::Spec { .. } => false,
    };
    let many_mrs = app.many_mrs();
    let rows = drafts.iter().map(|draft| {
        let (edit, gone) = (draft.id.clone(), draft.id.clone());
        let editing = record.editing.as_deref() == Some(draft.id.as_str());
        let body = if editing && !inline(draft) {
            draft_editor(record, &draft.id, k)
        } else {
            text(draft.text.clone())
                .font(k.ty.small)
                .color(k.c.text_base)
                .wrap()
                .w_full()
        };
        col()
            .key(format!("draft-{}", draft.id))
            .role("group")
            .label(format!(
                "{} draft {}",
                draft.kind.said(),
                anchor_said(&draft.anchor, many_mrs)
            ))
            .gap(4.0)
            .padding(8.0)
            .w_full()
            .radius(k.radius.sm)
            .fill(k.c.layer_03)
            .child(
                text(anchor_said(&draft.anchor, many_mrs))
                    .font(k.ty.small)
                    .color(k.c.text_muted)
                    .truncate(),
            )
            .child(
                text(draft.kind.said())
                    .key(format!("draft-kind-{}", draft.id))
                    .font(k.ty.small_medium)
                    .color(k.c.info.icon),
            )
            .child(body)
            .child(
                row()
                    .gap(4.0)
                    .child(
                        Button::new("Edit")
                            .variant(ButtonVariant::Ghost)
                            .on_press(move |app: &mut App| app.edit_draft(&edit))
                            .build(k)
                            .key(format!("draft-edit-{}", draft.id)),
                    )
                    .child(
                        Button::new("Remove")
                            .variant(ButtonVariant::Ghost)
                            .on_press(move |app: &mut App| app.remove_draft(&gone))
                            .build(k)
                            .key(format!("draft-remove-{}", draft.id)),
                    ),
            )
    });
    let choices = app.delivery_choices();
    let picked = app.delivery_choice();
    let to = if choices.len() <= 1 {
        let label = picked
            .as_ref()
            .map_or_else(|| "the agent at work".to_string(), |c| c.label.clone());
        col().gap(4.0).child(heading("Send to", k)).child(
            text(label.clone())
                .key("deliver-to")
                .label(format!("Send to {label}"))
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .wrap()
                .w_full(),
        )
    } else {
        col().gap(4.0).child(heading("Send to", k)).child(
            row()
                .key("deliver-to")
                .role("radiogroup")
                .label("Send to")
                .gap(4.0)
                .flex_wrap()
                .children(choices.iter().map(|c| {
                    let key = c.key.clone();
                    let chosen = picked.as_ref().is_some_and(|p| p.key == c.key);
                    Button::new(c.label.clone())
                        .variant(if chosen {
                            ButtonVariant::Neutral
                        } else {
                            ButtonVariant::Ghost
                        })
                        .on_press(move |app: &mut App| {
                            if let Some(record) = &mut app.record.open {
                                record.to = Some(key.clone());
                            }
                        })
                        .build(k)
                        .key(format!("deliver-to-{}", slug(&c.key)))
                        .role("radio")
                        .checked(chosen)
                })),
        )
    };
    let count = drafts.len();
    let comments = if count == 1 {
        "1 comment".to_string()
    } else {
        format!("{count} comments")
    };
    let back = picked
        .as_ref()
        .is_some_and(|p| p.key == super::agents::FOLLOW_UP);
    let send = Button::new(if back {
        format!("Send back with {comments}…")
    } else {
        format!("Send {comments}")
    })
    .variant(ButtonVariant::Submit)
    .disabled(app.record.sending || app.sending_to_task_chat() || picked.is_none())
    .on_press(App::send_review)
    .build(k)
    .key("send-review");
    let goes = match &picked {
        Some(_) if back => format!(
            "A follow-up of Run {} starts on the same branch, with your note and these comments.",
            record.run
        ),
        Some(p) if p.key == super::agents::TASK_CHAT => {
            "They go privately, as one message, to the Task chat.".to_string()
        }
        Some(p) => format!(
            "They go privately, as one message, to {} on Run {}.",
            p.label, record.run
        ),
        None if record.run.is_empty() => {
            "Nobody can take them yet: no Run has started, and the Task chat cannot.".to_string()
        }
        None => format!(
            "Nobody is live on Run {} to take them, and it offers no follow-up Run.",
            record.run
        ),
    };
    let unavailable = picked.is_none();
    let send = send.description(goes.clone());
    let goes = text(goes.clone())
        .key(if unavailable {
            "send-unavailable"
        } else {
            "review-goes"
        })
        .label(goes)
        .font(k.ty.text_xsmall)
        .color(k.c.text_muted)
        .wrap();
    let panel = col()
        .key("review-comments")
        .role("group")
        .label("Review comments")
        .gap(8.0)
        .padding(12.0)
        .min_h(0.0)
        .radius(k.radius.md)
        .fill(k.c.layer_02)
        .border(1.0, k.c.border_base)
        .child(heading("Review comments", k))
        .child(match whole {
            true => col().gap(6.0).w_full().children(rows),
            false => col()
                .gap(6.0)
                .grow(1.0)
                .min_h(0.0)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .children(rows),
        })
        .children(match &record.send_back {
            Some(form) => vec![send_back_form(app, form, k)],
            None => vec![to, goes, send],
        });
    match whole {
        true => panel.scroll(ScrollSpec {
            stick_bottom: false,
        }),
        false => panel,
    }
}

/// Send back: the note a follow-up Run starts with, drafted and editable, and the host's no.
fn send_back_form(app: &App, form: &super::SendBack, k: &Kit) -> El {
    let refused = form.refused.as_ref().map(|why| {
        text(why.clone())
            .key("send-back-refused")
            .label(why.clone())
            .font(k.ty.text_small)
            .color(k.c.danger.icon)
            .wrap()
            .w_full()
    });
    col()
        .key("send-back-form")
        .role("group")
        .label("Send back to the builder")
        .gap(8.0)
        .child(heading("Send back to the builder", k))
        .child(
            text(
                "A follow-up Run starts on the same branch with this note. The comments follow it.",
            )
            .font(k.ty.text_xsmall)
            .color(k.c.text_muted)
            .wrap(),
        )
        .child(
            TextArea::new(&form.note)
                .width(None)
                .placeholder("Say what is wrong or missing")
                .label("What should change")
                .auto_grow(4, 12)
                .on_edit(|app: &mut App| {
                    match app.record.open.as_mut().and_then(|r| r.send_back.as_mut()) {
                        Some(form) => &mut form.note,
                        None => unreachable!("Send back is open"),
                    }
                })
                .build(k)
                .key("send-back-note"),
        )
        .children(refused)
        .child(
            row()
                .gap(8.0)
                .child(
                    Button::new("Send back")
                        .variant(ButtonVariant::Submit)
                        .disabled(app.record.sending)
                        .on_press(App::send_back)
                        .build(k)
                        .key("send-back"),
                )
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .on_press(|app: &mut App| {
                            if let Some(record) = &mut app.record.open {
                                record.send_back = None;
                            }
                        })
                        .build(k)
                        .key("send-back-cancel"),
                ),
        )
}

/// Where a finding opens on the revision its reviewer read: the change at its recorded head
/// and its lines; none without a head, a line or the merge request reviewed.
pub(super) fn recorded_at(
    reviewed: Option<&String>,
    finding: &Finding,
) -> Option<(Change, Recorded)> {
    let head = finding.head.clone().filter(|head| !head.is_empty())?;
    let mr = reviewed?.clone();
    let reference = read_mr_ref(&mr)?;
    let first = finding.line? as u32;
    let change = Change {
        label: format!("{}{}", mr_words(&reference).sign, reference.iid),
        mr,
        head,
    };
    let side = match finding.side {
        Some(FindingSide::Old) => rune_kit::diff::Side::Old,
        _ => rune_kit::diff::Side::New,
    };
    let recorded = Recorded {
        path: finding.file.clone()?,
        side,
        first,
        last: finding.end.map_or(first, |end| (end as u32).max(first)),
        quote: finding.quote.clone(),
    };
    Some((change, recorded))
}

fn review_tab(record: &Record, k: &Kit) -> El {
    let Some(detail) = record.detail() else {
        return unread(record, "Reading the review…", k);
    };
    let review = match &detail.review {
        Review::Text(t) => Some(section("review-text", "Review", k, [markdown(&t.text, k)])),
        Review::None(_) => None,
    };
    let findings = (!detail.findings.is_empty()).then(|| super::findings::pane(record, detail, k));
    let source = match &record.source {
        Some(Landing::Source { file, line, .. }) => Some(source_file(record, file, *line, k)),
        _ => None,
    };
    col()
        .key("review")
        .gap(16.0)
        .w_full()
        .children(source)
        .children(review)
        .children(findings)
}

/// The Checks not proved lead; every Check is under its fold.
fn unproved_checks(
    app: &App,
    record: &Record,
    verifications: &[Verification],
    k: &Kit,
) -> Option<El> {
    let groups = check_groups(verifications);
    (!groups.is_empty()).then(|| {
        let open: Vec<Vec<&Verification>> =
            groups.iter().filter(|g| !proved(g[0])).cloned().collect();
        let unproved = if open.is_empty() {
            quiet("Every check is proved.", k)
        } else {
            checks_table(app, record, &open, k)
        };
        section(
            "unproved-checks",
            &checks_said(&groups),
            k,
            [
                unproved,
                fold(
                    app,
                    k,
                    "fold-all-checks",
                    "all-checks",
                    "All checks".into(),
                    || checks_table(app, record, &groups, k),
                ),
            ],
        )
    })
}

fn checks_said(groups: &[Vec<&Verification>]) -> String {
    let proved = groups.iter().filter(|g| proved(g[0])).count();
    format!("Checks · {proved} of {} proved", groups.len())
}

/// Each check by its name, its newest attempt leading and the earlier ones folded under it.
fn checks_table(app: &App, record: &Record, groups: &[Vec<&Verification>], k: &Kit) -> El {
    col()
        .gap(6.0)
        .w_full()
        .children(groups.iter().map(|attempts| {
            let newest = attempts[0];
            let name = &newest.name;
            let n = attempts.len();
            let said = format!(
                "{name}: {}, {n} attempt{}",
                if proved(newest) {
                    "proved"
                } else {
                    "not proved"
                },
                if n == 1 { "" } else { "s" }
            );
            let earlier = (n > 1).then(|| {
                let folded = match n - 1 {
                    1 => "1 earlier attempt".to_string(),
                    m => format!("{m} earlier attempts"),
                };
                fold(
                    app,
                    k,
                    &format!("fold-check-{}", slug(name)),
                    &format!("check:{name}"),
                    folded,
                    || {
                        col()
                            .w_full()
                            .children(attempts[1..].iter().map(|v| verification_row(v, record, k)))
                    },
                )
            });
            col()
                .key(format!("checks-{}", slug(name)))
                .role("group")
                .label(said)
                .w_full()
                .child(verification_row(newest, record, k))
                .children(earlier)
        }))
}

/// A file as it is now, read-only, its line numbered and the one followed marked.
fn source_file(record: &Record, file: &str, line: Option<u32>, k: &Kit) -> El {
    let body = match record.items.get(&format!("file:{file}")) {
        Some(Item::Read(bytes)) => {
            let said = String::from_utf8_lossy(bytes);
            col().children(said.lines().enumerate().map(|(at, one)| {
                let n = at as u32 + 1;
                let here = Some(n) == line;
                row()
                    .key(format!("source-line-{n}"))
                    .gap(12.0)
                    .fill(if here { k.c.layer_03 } else { k.c.layer_01 })
                    .child(
                        text(format!("{n:>4}"))
                            .font(k.ty.mono)
                            .color(k.c.text_faint),
                    )
                    .child(
                        text(one.to_string())
                            .font(k.ty.mono)
                            .color(k.c.text_base)
                            .wrap_anywhere()
                            .grow(1.0)
                            .min_w(0.0),
                    )
            }))
        }
        Some(Item::Failed(why)) => quiet(format!("{file} could not be read: {why}"), k),
        _ => quiet("Reading…", k),
    };
    let said = match line {
        Some(l) => format!("{file}:{l}, as it is now"),
        None => format!("{file}, as it is now"),
    };
    section("source-file", &said, k, [body])
}

fn verification_row(
    v: &collie_desktop_protocol::generated::Verification,
    record: &Record,
    k: &Kit,
) -> El {
    verification_row_run(v, record, None, k)
}

fn verification_row_run(
    v: &collie_desktop_protocol::generated::Verification,
    record: &Record,
    run: Option<&str>,
    k: &Kit,
) -> El {
    use collie_desktop_protocol::generated::GlyphState;
    let expected = crate::flow::written(&v.expect);
    let state = match &v.result {
        _ if proved(v) => GlyphState::Done,
        VerificationResult::Unstable => GlyphState::NeedsYou,
        _ => GlyphState::Failed,
    };
    let result = crate::flow::written(&v.result);
    let by = crate::flow::written(&v.by);
    let title = text(v.name.clone())
        .font(k.ty.mono)
        .color(k.c.text_base)
        .truncate()
        .grow(1.0)
        .min_w(120.0);
    let verdict = text(format!("{result}, expected {expected}"))
        .font(k.ty.text_xsmall)
        .color(k.c.text_muted);
    let step = v
        .step
        .clone()
        .flatten()
        .map_or_else(String::new, |step| format!(" · {step}"));
    let ran = text(format!(
        "exit {} · {by} · {}{step}",
        v.exit,
        when_of(&v.at, now())
    ))
    .font(k.ty.text_xsmall)
    .color(k.c.text_faint)
    .w(170.0)
    .align(rune::Align::End);
    let duration = text(
        v.seconds
            .map_or_else(String::new, |seconds| model::duration(seconds * 1000.0)),
    )
    .font(k.ty.text_xsmall)
    .color(k.c.text_faint);
    let facts = row()
        .flex_wrap()
        .justify_end()
        .center_y()
        .gap(4.0)
        .shrink()
        .min_w(170.0)
        .child(duration)
        .child(verdict)
        .child(ran);
    let item = match run {
        Some(run) => format!("run:{run}:verification:{}", v.id),
        None => format!("verification:{}", v.id),
    };
    evidence_text(
        EvidenceRow {
            key: format!("check-{}", v.id),
            item,
            label: format!("{}: {result}, expected {expected}, exit {}", v.name, v.exit),
            parts: vec![crate::flow::glyph::glyph(&state, 14.0, k), title, facts],
            aside: None,
        },
        record,
        k,
    )
}

/// A row of the Evidence tab whose item opens under it: a check's output, a kept log, a note.
struct EvidenceRow {
    key: String,
    item: String,
    label: String,
    parts: Vec<El>,
    /// Beside the row, outside its press: a file's Open.
    aside: Option<El>,
}

/// An `EvidenceText.vue`: the row opens and closes on a press, Space or Enter, reading its item
/// the first time; the text is monospace, selectable and scrolls within its box.
fn evidence_text(row_of: EvidenceRow, record: &Record, k: &Kit) -> El {
    let EvidenceRow {
        key,
        item,
        label,
        parts,
        aside,
    } = row_of;
    let open = record.expanded.contains(&item);
    let chevron = if open {
        &icons::CHEVRON_DOWN
    } else {
        &icons::CHEVRON_RIGHT
    };
    let toggled = item.clone();
    let keyed = item.clone();
    let head = row()
        .key(key.clone())
        .role("button")
        .label(label)
        .expanded(open)
        .focusable(true)
        .focus_ring(2.0, 0.0, k.c.border_focus)
        .gap(10.0)
        .flex_wrap()
        .center_y()
        .min_h(32.0)
        .py(4.0)
        .pl(4.0)
        .pr(8.0)
        .grow(1.0)
        .min_w(0.0)
        .radius(k.radius.sm)
        .hover(k.c.surface_hover)
        .on_press(move |app: &mut App| app.toggle_evidence(&toggled))
        // Space presses it as any button; Enter too, as a disclosure takes it.
        .on_key(move |app: &mut App, ev: &KeyEvent, _: &mut Tx| {
            let enter = ev.key == Key::Enter && ev.mods == rune::Mods::default();
            if enter {
                app.toggle_evidence(&keyed);
            }
            enter
        })
        .child(
            rune::icon(chevron, 14.0)
                .color(k.c.icon_muted)
                .a11y_hidden(),
        )
        .children(parts);
    let line = row()
        .gap(4.0)
        .center_y()
        .w_full()
        .child(head)
        .children(aside);
    let body = open.then(|| {
        let said = match record.items.get(&item) {
            Some(Item::Read(bytes)) => {
                let plain = super::evidence::without_escapes(&String::from_utf8_lossy(bytes));
                if plain.trim().is_empty() {
                    quiet("It is empty.", k).key(format!("{key}-text"))
                } else {
                    mono(&plain, &format!("{key}-text"), k)
                }
            }
            Some(Item::Failed(why)) => {
                quiet(format!("Could not be read: {why}"), k).key(format!("{key}-failed"))
            }
            _ => quiet("Reading…", k)
                .role("status")
                .key(format!("{key}-reading")),
        };
        col()
            .key(format!("{key}-body"))
            .w_full()
            .max_h(360.0)
            .padding(10.0)
            .radius(k.radius.sm)
            .fill(k.c.layer_01)
            .border(1.0, k.c.border_weak)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .child(said)
    });
    col()
        .key(format!("{key}-box"))
        .gap(4.0)
        .w_full()
        .child(line)
        .children(body)
}

fn image_box(record: &Record, item: &EvidenceItem, k: &Kit) -> El {
    let key = format!("evidence:{}", item.name);
    let shot = match record.items.get(&key) {
        Some(Item::Image(image)) => rune::el()
            .pixels_fit(image.pixels(), SurfaceFit::Fit)
            .w_full()
            .h(260.0)
            .radius(k.radius.md)
            .fill(k.c.layer_01)
            .border(1.0, k.c.border_weak),
        Some(Item::Failed(why)) => quiet(why.clone(), k),
        _ => quiet("Reading…", k),
    };
    col()
        .key(format!("shot-{}", slug(&item.name)))
        .role("img")
        .label(item.name.clone())
        .gap(6.0)
        .grow(1.0)
        .min_w(0.0)
        .child(shot)
        .child(
            text(item.name.clone())
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted)
                .truncate(),
        )
}

impl App {
    /// Reads the images the Evidence tab draws.
    pub(super) fn read_shots(&mut self) {
        let Some(detail) = self.record.open.as_ref().and_then(Record::detail) else {
            return;
        };
        let shots: Vec<String> = detail
            .evidence
            .iter()
            .filter(|e| super::evidence::is_image(&e.name))
            .map(|e| format!("evidence:{}", e.name))
            .collect();
        for shot in shots {
            self.read_item(&shot);
        }
    }
}

fn evidence_tab(app: &App, record: &Record, k: &Kit) -> El {
    let Some(detail) = record.detail() else {
        return unread(record, "Reading the evidence…", k);
    };
    let sorted = sort_evidence(&detail.evidence);
    let groups = check_groups(&detail.verifications);
    let checks = (!groups.is_empty()).then(|| {
        section(
            "checks",
            &checks_said(&groups),
            k,
            [checks_table(app, record, &groups, k)],
        )
    });
    let gallery = (!sorted.gallery.is_empty()).then(|| {
        section(
            "gallery",
            "Screenshots",
            k,
            sorted
                .gallery
                .iter()
                .map(|one| {
                    let shots: Vec<&EvidenceItem> = [&one.before, &one.after, &one.alone]
                        .into_iter()
                        .flatten()
                        .collect();
                    row()
                        .key(format!("gallery-{}", slug(&one.key)))
                        .gap(12.0)
                        .w_full()
                        .children(shots.into_iter().map(|s| image_box(record, s, k)))
                })
                .collect::<Vec<_>>(),
        )
    });
    // Logs and notes open under their rows; reports and videos only in the browser.
    let listed = |key: &str, said: &str, files: &[EvidenceItem], prefix: &str, read: bool| {
        (!files.is_empty()).then(|| {
            section(
                key,
                said,
                k,
                files
                    .iter()
                    .map(|f| {
                        let item = format!("{prefix}:{}", f.name);
                        if read {
                            text_file_row(&item, &f.name, f.bytes, record, k)
                        } else {
                            file_row(&item, &f.name, f.bytes, record, k)
                        }
                    })
                    .collect::<Vec<_>>(),
            )
        })
    };
    let reports = listed(
        "reports",
        "Reports, opened sandboxed in the browser",
        &sorted.reports,
        "evidence",
        false,
    );
    let videos = listed("videos", "Videos", &sorted.videos, "evidence", false);
    let files = listed(
        "evidence-files",
        "Logs and files",
        &sorted.files,
        "evidence",
        true,
    );
    let handoffs = detail.handoff_files.clone().flatten().unwrap_or_default();
    let handoffs = listed("handoff-files", "Handoff notes", &handoffs, "handoff", true);
    let m = &detail.outcome.metrics;
    let mut metrics = vec![fact("Rework", format!("{}", m.rework), k)];
    let metrics_of = |rows: Vec<El>| [facts(rows)];
    metrics.extend(
        m.time_to_first_evidence
            .map(|t| fact("First evidence", super::when::minutes(t), k)),
    );
    metrics.extend(m.halts.iter().map(|h| fact("Halt", h.clone(), k)));
    metrics.extend(m.obstacles.iter().map(|o| fact("Obstacle", o.clone(), k)));
    let empty = checks.is_none()
        && gallery.is_none()
        && reports.is_none()
        && videos.is_none()
        && files.is_none()
        && handoffs.is_none();
    let none = empty.then(|| quiet("This Run has recorded no evidence yet.", k));
    let parts = none
        .into_iter()
        .chain(checks)
        .chain(gallery)
        .chain(reports)
        .chain(videos)
        .chain(files)
        .chain(handoffs)
        .chain([section("metrics", "Metrics", k, metrics_of(metrics))]);
    ruled(col().key("evidence").w_full(), parts, k)
}

fn log_tab(record: &Record, k: &Kit) -> El {
    let whole = record.items.get("log");
    let tail = record.detail().and_then(|d| d.tail.as_ref());
    let (said, cut) = match (whole, tail) {
        (Some(Item::Read(bytes)), _) => (String::from_utf8_lossy(bytes).into_owned(), None),
        (Some(Item::Reading), Some(Review::Text(t))) => {
            (t.text.clone(), Some("This is cut short; reading the rest…"))
        }
        (Some(Item::Failed(_)), Some(Review::Text(t))) => (
            t.text.clone(),
            Some("This is cut short; the rest could not be read."),
        ),
        (_, Some(Review::Text(t))) => (t.text.clone(), t.truncated.then_some("")),
        (_, Some(Review::None(none))) => return quiet(none.reason.clone(), k),
        (_, None) => return unread(record, "Reading the log…", k),
    };
    let more = cut.map(|note| {
        let bar = row().key("log-bar").gap(12.0).center_y().w_full().child(
            text("Showing the end of the log")
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted)
                .grow(1.0),
        );
        if note.is_empty() {
            bar.child(
                Button::new("Read the whole log")
                    .variant(ButtonVariant::Ghost)
                    .on_press(|app: &mut App| app.read_item("log"))
                    .build(k)
                    .key("log-whole"),
            )
        } else {
            bar.child(
                text(note)
                    .role("status")
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_muted),
            )
        }
    });
    col()
        .key("log")
        .gap(8.0)
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .children(more)
        .child(collie_desktop_chat::glide::smooth::<App>(
            col()
                .key("log-text")
                .grow(1.0)
                .min_h(0.0)
                .w_full()
                .padding(12.0)
                .radius(k.radius.lg)
                .fill(k.c.layer_01)
                .border(1.0, k.c.border_weak)
                .scroll(ScrollSpec { stick_bottom: true })
                .child(mono(&said, "log-lines", k)),
            "log-text",
        ))
}

/// The agent shown, as one line: its state and what it is doing now.
fn agent_one(tab: &super::agents::AgentTab, k: &Kit) -> El {
    row()
        .key("agent-one")
        .gap(8.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .child(agent_dot(&tab.state, k))
        .child(
            text(tab.label.clone())
                .font(k.ty.text_xsmall_medium)
                .color(k.c.text_base)
                .truncate()
                .shrink(),
        )
        .child(
            text(match &tab.now {
                Some(now) => format!("{} · {now}", tab.state),
                None => tab.state.clone(),
            })
            .font(k.ty.text_xsmall)
            .color(k.c.text_faint)
            .truncate()
            .shrink()
            .min_w(0.0),
        )
}

fn agent_dot(state: &str, k: &Kit) -> El {
    rune::el()
        .size(6.0, 6.0)
        .radius(3.0)
        .fill(status_tone(state, k).icon)
        .a11y_hidden()
}

/// How far a pane got; Connecting until one is asked for.
fn pane_link(held: Option<&Held>) -> Link {
    held.map_or(Link::Connecting, |held| held.link())
}

fn whose(held: Option<&Held>) -> String {
    held.and_then(|held| held.agent.as_ref())
        .map_or_else(|| "the pane".to_string(), |a| format!("the pane of {a}"))
}

/// A pane's facts after its lead: where it is and what became of files given to it, then
/// how far it got.
fn pane_facts(
    app: &App,
    (installation, machine): (&str, &str),
    held: Option<&Held>,
    link: &Link,
    k: &Kit,
    with_place: bool,
) -> (Vec<El>, Vec<El>) {
    let away = (!app.installation_live(installation)).then(|| {
        let pane = whose(held);
        let seen = app
            .installation_seen(installation)
            .map(|at| format!(", {}", crate::board::as_of_said(at, app.offset())))
            .unwrap_or_default();
        pill(
            "terminal-away",
            &format!("Out of reach · last drawn{seen}"),
            &format!("{machine} is out of reach; this is what {pane} last drew{seen}."),
            k.c.warning,
            k,
        )
    });
    let said = match link {
        Link::Live => None,
        Link::Connecting => Some(("Connecting…", status_tone("", k))),
        Link::NoPane => Some(("No pane", k.c.warning)),
        Link::Failed(_) => Some(("Not connected", k.c.danger)),
        Link::Ended(_) => Some(("Disconnected", k.c.danger)),
    };
    let status =
        said.map(|(said, tone)| pill("terminal-link", said, &format!("Pane: {said}"), tone, k));
    let place = held
        .and_then(|held| held.place())
        .filter(|_| with_place)
        .map(|place| {
            text(place)
                .key("terminal-where")
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted)
                .truncate()
                .shrink()
                .min_w(0.0)
        });
    // In the bar: a line of its own would take a row from the pane under its program.
    let files_said = held.and_then(|held| held.said.clone()).map(|said| {
        text(said.clone())
            .key("terminal-said")
            .role("status")
            .label(said)
            .font(k.ty.small)
            .color(k.c.text_muted)
            .truncate()
            .shrink()
            .min_w(0.0)
    });
    (
        place.into_iter().chain(files_said).collect(),
        away.into_iter().chain(status).collect(),
    )
}

/// Why the pane is not live, naming whose it is, with Reconnect; none while it connects or is
/// live.
fn pane_ended(link: &Link, machine: &str, held: Option<&Held>, side: Side, k: &Kit) -> Option<El> {
    let plain = |why: &str| crate::shell::panes::plainly(why, machine);
    let pane = whose(held);
    let why = match link {
        Link::Failed(why) => format!("Couldn't connect to {pane}: {}", plain(why)),
        Link::Ended(why) => format!("{} disconnected: {}", capital(&pane), plain(why)),
        Link::NoPane => "This Run has no live agent's pane to show here.".to_string(),
        Link::Connecting | Link::Live => return None,
    };
    let danger = !matches!(link, Link::NoPane);
    Some(
        row()
            .key("terminal-ended")
            .role(if danger { "alert" } else { "status" })
            .label(why.clone())
            .gap(12.0)
            .center_y()
            .w_full()
            .child(
                text(why)
                    .font(k.ty.small)
                    .color(if danger {
                        k.c.danger.fg
                    } else {
                        k.c.text_muted
                    })
                    .wrap()
                    .grow(1.0)
                    .min_w(0.0)
                    .a11y_hidden(),
            )
            .child(
                Button::new("Reconnect")
                    .variant(ButtonVariant::Outline)
                    .on_press(move |app: &mut App| app.reconnect_side(side))
                    .build(k)
                    .key("terminal-reconnect"),
            ),
    )
}

fn shown_tab(app: &mut App) -> Option<&mut Pane> {
    app.terminal.as_mut().map(|held| &mut held.tab)
}

fn beside_tab(app: &mut App) -> Option<&mut Pane> {
    app.beside.as_mut().map(|held| &mut held.tab)
}

fn step_tab(app: &mut App) -> Option<&mut Pane> {
    app.step.as_mut().map(|held| &mut held.tab)
}

fn manager_tab(app: &mut App) -> Option<&mut Pane> {
    app.manager.as_mut().map(|held| &mut held.tab)
}

fn popped_tab(app: &mut App, n: usize) -> Option<&mut Pane> {
    app.popped.get_mut(n)?.as_mut().map(|held| &mut held.tab)
}

/// The pane's grid, and what is said over it while there is nothing to draw.
fn pane_grid(held: Option<&Held>, side: Side, link: &Link, k: &Kit) -> Vec<El> {
    let waiting = |key: &str, said: &str| {
        col()
            .key(key.to_string())
            .role("status")
            .label(said.to_string())
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .center()
            .gap(8.0)
            .child(rune::icon(&icons::TERMINAL, 20.0).color(k.c.icon_faint))
            .child(
                text(said.to_string())
                    .font(k.ty.small)
                    .color(k.c.text_muted)
                    .a11y_hidden(),
            )
    };
    let over = match link {
        Link::Connecting => Some(waiting("terminal-connecting", "Connecting to the pane…")),
        Link::NoPane => Some(waiting("terminal-no-pane", "No pane to show")),
        Link::Failed(_) => Some(waiting("terminal-not-connected", "Not connected")),
        Link::Live | Link::Ended(_) => None,
    };
    let grid = held.map(|held| {
        held.set_surface(rgb_of(k.c.text_base), rgb_of(k.c.bg_base));
        match side {
            Side::Shown => terminal(&held.tab, shown_tab),
            Side::Beside => terminal(&held.tab, beside_tab),
            Side::Step => terminal(&held.tab, step_tab),
            Side::Popped(n) => terminal(&held.tab, move |app: &mut App| popped_tab(app, n)),
            Side::Manager => terminal(&held.tab, manager_tab),
        }
    });
    grid.into_iter().chain(over).collect()
}

/// How an agent's status reads on its pane and its tab, with its glyph.
pub(crate) fn agent_status(state: &str) -> (GlyphState, &'static str) {
    match state {
        "working" => (GlyphState::Running, "Working"),
        "blocked" => (GlyphState::NeedsYou, "Waiting on you"),
        _ => (GlyphState::Waiting, "Idle"),
    }
}

/// A record narrower than this, padding included, gives the pane's place a line under its bar.
const NARROW_RECORD: f32 = 400.0;
const NARROW_SPLIT: f32 = 760.0;

fn icon_action(icon: &'static rune::Icon, label: &str) -> IconButton {
    IconButton::new(icon)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(label.to_string())
        .help(label.to_string())
}

/// What a pane's frame names and offers, read from the record it is drawn in, or kept from
/// the record a popped-out pane left.
pub(crate) struct Framed {
    pub label: String,
    pub state: String,
    pub runs: Option<String>,
    pub installation: String,
    pub machine: String,
    pub narrow: bool,
    /// Whether the record is split, where Split is offered.
    pub split: Option<bool>,
    pub menu_open: bool,
    /// Whether it offers Pop out: a pane already in its own window does not.
    pub pops: bool,
    /// A Task chat's attach command, which its menu copies.
    pub attach: Option<String>,
}

fn framed_in(app: &App, record: &Record, side: Side, tabs: &[super::agents::AgentTab]) -> Framed {
    let name = app.pane(side).and_then(|held| held.agent.as_deref());
    let tab = tabs.iter().find(|tab| Some(tab.name.as_str()) == name);
    let split = record.split.is_some();
    Framed {
        label: tab.map_or_else(|| "Agent".to_string(), |tab| tab.label.clone()),
        state: tab.map(|tab| tab.state.clone()).unwrap_or_default(),
        runs: app.runs_of(side),
        installation: record.installation.clone(),
        machine: record.machine.clone(),
        narrow: record.width > 0.0 && record.width < NARROW_RECORD,
        split: (tabs.len() > 1 || split).then_some(split),
        menu_open: record.pane_menu == Some(side),
        pops: true,
        attach: tab
            .filter(|tab| tab.chat)
            .map(|tab| app.chat_attach(&tab.name)),
    }
}

/// A popped-out pane: its status still the board's, the rest kept from its record.
fn framed_out(app: &App, n: usize, out: &crate::shell::panes::Out) -> Framed {
    let name = app
        .pane(Side::Popped(n))
        .and_then(|held| held.agent.as_deref());
    let state = name
        .and_then(|name| app.served_state(&out.installation, name))
        .unwrap_or_else(|| super::agents::ENDED.to_string());
    Framed {
        label: out.label.clone(),
        state,
        runs: out.runs.clone(),
        installation: out.installation.clone(),
        machine: out.machine.clone(),
        narrow: false,
        split: None,
        menu_open: out.menu,
        pops: false,
        attach: out.attach.clone(),
    }
}

pub(crate) fn pane_frame(
    app: &App,
    side: Side,
    framed: Framed,
    lead: El,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let held = app.pane(side);
    let (glyph, status) = agent_status(&framed.state);
    let runs = framed.runs.clone().map(|said| {
        text(said.clone())
            .key("pane-harness")
            .label(format!("Harness and model: {said}"))
            .help(said)
            .font(k.ty.text_xsmall)
            .color(k.c.text_muted)
    });
    let link = pane_link(held);
    // WARNING: a narrow record's header line keeps only the label, status glyph and actions; the status word, harness · model and Machine go on two lines under it.
    let narrow = framed.narrow;
    let at = (framed.installation.as_str(), framed.machine.as_str());
    let (said, state) = pane_facts(app, at, held, &link, k, narrow);
    let place = held
        .and_then(|held| held.place())
        .filter(|_| !narrow)
        .unwrap_or_else(|| framed.machine.clone());
    let status_said = text(status)
        .key("pane-status-said")
        .help(status)
        .font(k.ty.text_xsmall)
        .color(k.c.text_muted)
        .a11y_hidden();
    let machine = text(place.clone())
        .key("pane-machine")
        .label(format!("Machine: {}", framed.machine))
        .help(place)
        .font(k.ty.text_xsmall)
        .color(k.c.text_muted);
    let (lead, status_said, runs, machine, inline, state, under) = if narrow {
        let line = |key: &str| row().key(key).gap(8.0).center_y().w_full();
        let under = vec![
            line("terminal-status")
                .child(status_said)
                .children(said)
                .children(state),
            line("terminal-runs")
                .children(runs.map(|runs| runs.truncate().shrink().min_w(0.0)))
                .child(machine),
        ];
        let lead = lead.truncate().shrink().min_w(0.0);
        (lead, None, None, None, Vec::new(), Vec::new(), under)
    } else {
        let machine = machine.truncate().shrink().min_w(0.0);
        (
            lead,
            Some(status_said),
            runs,
            Some(machine),
            said,
            state,
            Vec::new(),
        )
    };
    let split = framed.split == Some(true);
    let id = match side {
        Side::Shown => "pane-shown".to_string(),
        Side::Beside => "pane-beside".to_string(),
        Side::Step => "pane-step".to_string(),
        Side::Popped(n) => format!("pane-popped-{n}"),
        Side::Manager => "pane-manager".to_string(),
    };
    let trigger = icon_action(&icons::MORE, "Pane actions")
        .expanded(framed.menu_open)
        .on_press(move |app: &mut App| app.toggle_pane_menu(side))
        .build(k)
        .key("pane-menu");
    let menu = Menu::new(format!("{id}-actions"))
        .trigger(trigger)
        .open(framed.menu_open)
        .placement(rune_kit::Placement::BottomEnd)
        .on_close(|app: &mut App| app.close_pane_menu())
        .item(MenuItem::new("Reconnect").on_select(move |app: &mut App| {
            app.close_pane_menu();
            app.reconnect_side(side);
        }));
    let menu = match framed.attach.clone() {
        Some(attach) => menu.item(MenuItem::new("Copy attach command").on_select_tx(
            move |app: &mut App, tx: &mut Tx| {
                app.close_pane_menu();
                tx.copy(attach.clone());
            },
        )),
        None => menu,
    }
    .build(k, layer);
    let head = row()
        .key("pane-head")
        .gap(if narrow { 4.0 } else { 10.0 })
        .center_y()
        .w_full()
        .h(36.0)
        .pl(6.0)
        .pr(4.0)
        .fill(k.c.layer_01)
        .child(lead)
        .child(
            row()
                .key("pane-status")
                .role("status")
                .label(format!("Status: {status}"))
                .gap(6.0)
                .center_y()
                .child(crate::flow::glyph::glyph(&glyph, 12.0, k))
                .children(status_said),
        )
        .children(runs)
        .children(machine)
        .children(inline)
        .child(rune::spacer())
        .children(state)
        .children(framed.split.map(|split| {
            icon_action(
                &icons::COLUMNS,
                if split {
                    "Close the split"
                } else {
                    "Split: add a terminal beside this one"
                },
            )
            .on_press(|app: &mut App| app.toggle_split())
            .build(k)
            .key("pane-split")
        }))
        .children(framed.pops.then(|| {
            icon_action(&icons::POP_OUT, "Pop out to its own window")
                .on_press(move |app: &mut App| app.pop_out(side))
                .build(k)
                .key("pane-pop-out")
        }))
        .child(menu);
    let place =
        (!under.is_empty()).then(|| col().key("terminal-place").px(6.0).w_full().children(under));
    let focused = split && app.focused_side() == side;
    let frame = col()
        .key(id)
        .role("group")
        .label(format!("{} terminal", framed.label))
        .grow(1.0)
        .min_h(0.0)
        .min_w(0.0)
        .radius(k.radius.md)
        .border(
            1.0,
            if focused {
                k.c.border_strong
            } else {
                k.c.border_weak
            },
        )
        .clip_rounded(k.radius.md)
        .on_focus_within_change(move |app: &mut App, within: bool, _: &mut Tx| {
            if within {
                app.focus_side(side);
            }
        });
    frame
        .on_drop_files(
            move |app: &mut App, files: &[std::path::PathBuf], _: &mut Tx| {
                app.drop_on(side, files.to_vec())
            },
        )
        .child(head)
        .children(place)
        .children(pane_ended(&link, &framed.machine, held, side, k).map(|ended| ended.px(10.0)))
        .child(
            col()
                .key("terminal-body")
                .grow(1.0)
                .min_h(0.0)
                .w_full()
                .children(pane_grid(held, side, &link, k)),
        )
}

fn pane_title(said: String, k: &Kit) -> El {
    text(said)
        .key("pane-title")
        .font(k.ty.text_xsmall_medium)
        .color(k.c.text_base)
        .px(6.0)
}

fn terminal_tab(app: &App, record: &Record, k: &Kit, layer: &mut Vec<El>) -> El {
    let agents = app
        .task_of_record()
        .map(|t| t.agents.clone())
        .unwrap_or_default();
    let focused = app.focused_side();
    let shown = app.pane(focused).and_then(|held| held.agent.clone());
    let chat = app.chat_tab();
    // An agent the board no longer lists stays a tab, ended, beside the ones still there.
    let gone: Vec<Agent> = [Side::Shown, Side::Beside]
        .into_iter()
        .filter_map(|side| app.pane(side).and_then(|held| held.agent.clone()))
        .filter(|name| !agents.iter().any(|a| &a.name == name))
        .filter(|name| chat.as_ref().is_none_or(|chat| &chat.name != name))
        .map(|name| Agent {
            name,
            role: None,
            status: super::agents::ENDED.into(),
            now: None,
            run: record.run.clone(),
            fallback: None,
        })
        .collect();
    let shown_agent = agents
        .iter()
        .chain(gone.iter())
        .find(|a| Some(&a.name) == shown.as_ref());
    let mut tabs: Vec<_> = chat
        .into_iter()
        .chain(agent_tabs(&agents, shown_agent))
        .collect();
    for gone in gone.iter().filter(|g| Some(&g.name) != shown.as_ref()) {
        tabs.extend(agent_tabs(std::slice::from_ref(gone), None));
    }
    let strip = (tabs.len() > 1 || tabs.iter().any(|tab| tab.chat)).then(|| {
        segments(k)
            .key("agent-tabs")
            .role("tablist")
            .label("Agents")
            .focus_group()
            .shrink()
            .min_w(0.0)
            .children(tabs.iter().map(|tab| {
                let name = tab.name.clone();
                let chosen = Some(&tab.name) == shown.as_ref();
                let (glyph, _) = agent_status(&tab.state);
                segment(tab.label.clone(), chosen, k)
                    .gap(6.0)
                    .child(
                        crate::flow::glyph::glyph(&glyph, 12.0, k).key(format!("glyph-{glyph:?}")),
                    )
                    .on_press(move |app: &mut App| app.pick_agent(name.clone()))
                    .key(format!("agent-{}", tab.name))
                    .role("tab")
                    .label(match &tab.now {
                        Some(now) => format!("{}, {}: {now}", tab.label, tab.state),
                        None => format!("{}, {}", tab.label, tab.state),
                    })
            }))
    });
    let title_of = |side: Side| {
        let name = app.pane(side).and_then(|held| held.agent.as_deref());
        let label = tabs
            .iter()
            .find(|tab| Some(tab.name.as_str()) == name)
            .map_or_else(|| "Agent".to_string(), |tab| tab.label.clone());
        pane_title(label, k)
    };
    let split = record.split.is_some();
    let stacked = record.width > 0.0 && record.width < NARROW_SPLIT;
    let (shown_lead, strip_bar) = match (strip, split || stacked) {
        (Some(strip), false) => (strip, None),
        (strip, _) => (
            title_of(Side::Shown),
            strip.map(|strip| row().key("terminal-bar").w_full().child(strip)),
        ),
    };
    let shown_frame = match app.popped_agent(record, Side::Shown) {
        Some(n) => elsewhere(n, Some(shown_lead), k),
        None => pane_frame(
            app,
            Side::Shown,
            framed_in(app, record, Side::Shown, &tabs),
            shown_lead,
            k,
            layer,
        ),
    };
    let frames: Vec<El> = std::iter::once(shown_frame)
        .chain(split.then(|| {
            pane_frame(
                app,
                Side::Beside,
                framed_in(app, record, Side::Beside, &tabs),
                title_of(Side::Beside),
                k,
                layer,
            )
        }))
        .collect();
    let body = if stacked { col() } else { row() }
        .key("terminal-panes")
        .gap(10.0)
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .children(frames.into_iter().map(|frame| {
            if stacked || !split {
                frame.w_full()
            } else {
                frame.w(0.0)
            }
        }));
    col()
        .key("terminal-tab")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .gap(8.0)
        .instant_changes()
        .transition(Transition::none())
        .children(strip_bar)
        .child(body)
}

/// A working Step's own pane, drawn in its Terminal part with a way to the full Terminal tab.
fn step_terminal(app: &App, record: &Record, k: &Kit) -> El {
    let agents = app
        .task_of_record()
        .map(|t| t.agents.as_slice())
        .unwrap_or_default();
    let held = app.step.as_ref();
    let popped = app
        .step_pane()
        .filter(|_| held.is_none())
        .and_then(|agent| app.popped_at(&record.installation, &agent));
    if let Some(n) = popped {
        return col()
            .key("step-terminal")
            .grow(1.0)
            .min_h(0.0)
            .w_full()
            .child(elsewhere(n, None, k));
    }
    let shown = held.and_then(|held| held.agent.as_deref());
    let one = app
        .chat_tab()
        .into_iter()
        .chain(agent_tabs(agents, None))
        .find(|tab| Some(tab.name.as_str()) == shown)
        .map(|tab| agent_one(&tab, k));
    let link = pane_link(held);
    let open = Button::new("Go to pane")
        .variant(ButtonVariant::Ghost)
        .on_press(|app: &mut App| app.open_terminal_from("inspector-terminal"))
        .build(k)
        .key("inspector-terminal");
    let at = (record.installation.as_str(), record.machine.as_str());
    let (said, state) = pane_facts(app, at, held, &link, k, true);
    let bar = row()
        .key("terminal-bar")
        .gap(12.0)
        .center_y()
        .wrap()
        .w_full()
        .min_h(32.0)
        .children(one)
        .children(said)
        .child(rune::spacer())
        .children(state)
        .child(open);
    col()
        .key("step-terminal")
        .grow(1.0)
        .min_h(0.0)
        .gap(8.0)
        .w_full()
        .instant_changes()
        .transition(Transition::none())
        .child(bar)
        .children(pane_ended(&link, &record.machine, held, Side::Step, k))
        .child(
            col()
                .key("terminal-body")
                .grow(1.0)
                .min_h(0.0)
                .w_full()
                .radius(k.radius.md)
                .border(1.0, k.c.border_weak)
                .clip_rounded(k.radius.md)
                .children(pane_grid(held, Side::Step, &link, k)),
        )
}

/// A Step that has finished keeps no pane here: it says so, calmly, with the way to the
/// Terminal tab, where its agent can still be watched.
fn step_finished(node: &NodeRun, k: &Kit) -> El {
    let agent = node.agent.clone().flatten();
    let said = match (&agent, node.state == GlyphState::Expected) {
        (_, true) => inspector::quiet_work(node).to_string(),
        (Some(agent), false) => {
            format!("This Step is over; {agent}'s terminal shows here only while it works.")
        }
        (None, false) => "This Step is over, so it has no terminal to show here.".to_string(),
    };
    row()
        .key("step-finished")
        .gap(12.0)
        .center_y()
        .padding(14.0)
        .w_full()
        .radius(k.radius.md)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_weak)
        .child(rune::icon(&icons::TERMINAL, 16.0).color(k.c.icon_muted))
        .child(
            text(said)
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted)
                .wrap()
                .grow(1.0)
                .min_w(0.0),
        )
        .children(agent.map(|agent| {
            Button::new("Go to pane")
                .variant(ButtonVariant::Ghost)
                .on_press(move |app: &mut App| {
                    app.pick_agent(agent.clone());
                    app.open_terminal_from("inspector-terminal");
                })
                .build(k)
                .key("inspector-terminal")
        }))
}

/// A small rounded status, in `tone`.
fn pill(key: &str, said: &str, label: &str, tone: rune_kit::StateColors, k: &Kit) -> El {
    row()
        .key(key.to_string())
        .role("status")
        .label(label.to_string())
        .gap(6.0)
        .center_y()
        .h(22.0)
        .px(8.0)
        .radius(11.0)
        .fill(tone.bg)
        .child(
            text(said.to_string())
                .font(k.ty.text_xsmall_medium)
                .color(tone.fg)
                .a11y_hidden(),
        )
}

pub(crate) fn facts_tab(task: Option<&Task>, record: &Record, k: &Kit) -> El {
    let offered: Vec<_> = task
        .into_iter()
        .flat_map(|task| {
            cards::card_actions(task)
                .into_iter()
                .filter_map(move |action| {
                    let CardAction::Offer(offer) = action else {
                        return None;
                    };
                    let owner = offer.run.unwrap_or_else(|| task.run.clone());
                    let said = match offer.unavailable {
                        Some(why) => format!("{owner} — {why}"),
                        None => owner,
                    };
                    Some(fact(&offer.title, said, k))
                })
        })
        .collect();
    let offers = (!offered.is_empty()).then(|| section("facts-offers", "Offers", k, offered));
    let card = card_facts(task, record, k);
    let merges =
        task.map(|task| fact("Merges into", cards::merges_into(task), k).key("facts-merges-into"));
    let Some(detail) = record.detail() else {
        return col()
            .gap(4.0)
            .child(fact("Run", record.run.clone(), k))
            .child(fact("Machine", record.machine.clone(), k))
            .children(merges)
            .children(card)
            .children(offers);
    };
    let mut rows = vec![
        fact("Run", detail.id.clone(), k),
        fact("Machine", record.machine.clone(), k),
        fact("Directory", detail.dir.clone(), k),
        fact("Status", detail.status.clone(), k),
    ];
    rows.extend(merges);
    rows.extend(
        detail
            .started_by
            .clone()
            .flatten()
            .map(|s| fact("Started by", s, k)),
    );
    if detail.finished_at > 0.0 {
        rows.push(fact(
            "Finished",
            when_of(&iso_of(detail.finished_at), now()),
            k,
        ));
    }
    rows.extend(
        detail
            .revision
            .as_ref()
            .map(|r| fact("Revision", format!("{} · {}", r.epoch, r.seq), k)),
    );
    rows.extend(
        detail
            .diff
            .as_ref()
            .map(|d| fact("Diff base", d.base.clone(), k)),
    );
    rows.extend(
        detail
            .handoffs
            .iter()
            .map(|h| fact("Handoff", h.clone(), k)),
    );
    let agents = detail.agents.clone().flatten().unwrap_or_default();
    let agents = (!agents.is_empty()).then(|| {
        section(
            "facts-agents",
            "Agents",
            k,
            agents
                .iter()
                .enumerate()
                .map(|(at, a)| {
                    fact(&a.operation, format!("{} · {}", ran_on(a), a.agent), k)
                        .key(format!("agent-row-{at}"))
                })
                .collect::<Vec<_>>(),
        )
    });
    let steering = (!detail.steering.is_empty()).then(|| {
        section(
            "facts-steering",
            "Steering",
            k,
            detail
                .steering
                .iter()
                .map(|s| {
                    let said = s
                        .narrative
                        .clone()
                        .unwrap_or_else(|| format!("{} · {}", s.readiness, s.significance));
                    fact(&s.kind, format!("{said} · {}", when_of(&s.at, now())), k)
                })
                .collect::<Vec<_>>(),
        )
    });
    ruled(
        col().key("facts").max_w(READING_W).w_full(),
        [facts(rows)]
            .into_iter()
            .chain(agents)
            .chain(steering)
            .chain(card)
            .chain(offers),
        k,
    )
}

fn card_facts(task: Option<&Task>, record: &Record, k: &Kit) -> Vec<El> {
    let narratives = record
        .card
        .as_ref()
        .map(|card| card.narratives.as_slice())
        .or_else(|| task.and_then(|task| task.narratives.as_deref()))
        .unwrap_or_default();
    let tail = match &record.card {
        Some(card) => card
            .check
            .as_ref()
            .map(|check| (check.name.clone(), check.last_lines.clone())),
        None => task
            .and_then(|task| task.check.clone().flatten())
            .and_then(|check| Some((check.name, check.last_lines?))),
    };
    let reports = (!narratives.is_empty()).then(|| {
        section(
            "facts-reports",
            "Reports",
            k,
            narratives
                .iter()
                .map(|report| fact(&report.title, report.summary.clone(), k))
                .collect::<Vec<_>>(),
        )
    });
    let check = tail.map(|(name, lines)| {
        section(
            "facts-check",
            "Check",
            k,
            [fact(&name, lines.join("\n"), k)],
        )
    });
    reports.into_iter().chain(check).collect()
}

pub(super) fn mr_tab(record: &Record, tab: &str, k: &Kit) -> El {
    let Some(detail) = record.detail() else {
        return quiet("Reading…", k);
    };
    let panel_of: Option<DetailMr> = match tab.strip_prefix("mr:") {
        Some(id) => detail
            .mrs
            .as_ref()
            .and_then(|mrs| mrs.iter().find(|m| m.id == id))
            .and_then(|m| m.panel.clone()),
        None => detail.mr.clone(),
    };
    match panel_of {
        None => quiet("Not read yet.", k),
        Some(DetailMr::Unavailable(none)) => quiet(none.reason, k),
        Some(DetailMr::Details(mr)) => mr_panel(&mr, k),
    }
}

fn mr_panel(mr: &collie_desktop_protocol::generated::Details, k: &Kit) -> El {
    let reference = super::agents::MrRef {
        project: mr.project.clone(),
        iid: mr.iid.clone(),
    };
    let words = read_mr_ref(&mr.url).map_or_else(|| mr_words(&reference), |found| mr_words(&found));
    let url = mr.url.clone();
    let change = super::review::Change {
        mr: mr.url.clone(),
        label: format!("{}{}", words.sign, mr.iid),
        head: mr.head_sha.clone(),
    };
    let mut rows = vec![
        fact("State", mr.state.clone(), k),
        fact("Author", mr.author.clone(), k),
        fact(
            "Branches",
            format!("{} → {}", mr.source_branch, mr.target_branch),
            k,
        ),
        fact(
            &super::agents::capital(words.checks),
            mr.pipeline.clone(),
            k,
        ),
        fact("Approvals", mr.approvals.clone(), k),
        fact(
            "Threads",
            if mr.unresolved {
                "Unresolved".to_string()
            } else {
                "Resolved".into()
            },
            k,
        ),
        fact("Notes", format!("{}", mr.notes), k),
    ];
    if !mr.assignees.is_empty() {
        rows.push(fact("Assignees", mr.assignees.join(", "), k));
    }
    if let Some(merged) = &mr.merged_at {
        rows.push(fact("Merged", when_of(merged, now()), k));
    }
    if mr.auto_merge == Some(true) {
        rows.push(fact("Auto-merge", "On", k));
    }
    panel(k)
        .key("mr-panel")
        .role("group")
        .label(format!(
            "{} {}{}",
            super::agents::capital(words.noun),
            words.sign,
            mr.iid
        ))
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    text(format!("{}{}", words.sign, mr.iid))
                        .font(k.ty.ui_medium)
                        .color(k.c.text_muted),
                )
                .child(
                    text(mr.title.clone())
                        .font(k.ty.ui_medium)
                        .color(k.c.text_strong)
                        .wrap()
                        .grow(1.0)
                        .min_w(0.0),
                )
                .child(
                    Button::new("Diff")
                        .variant(ButtonVariant::Outline)
                        .on_press(move |app: &mut App| app.open_change_diff(change.clone()))
                        .build(k)
                        .key("mr-diff")
                        .label(format!("Show the {}'s diff", words.noun)),
                )
                .child(
                    Button::new("Open")
                        .variant(ButtonVariant::Outline)
                        .icon(&icons::OPEN_ASIDE)
                        .on_press(move |app: &mut App| app.open_link_in_record(url.clone()))
                        .build(k)
                        .key("mr-open")
                        .label(format!("Open the {} in the browser", words.noun)),
                ),
        )
        .child(col().gap(4.0).children(rows))
}

/// Where a pane is while it is drawn in the `n`th pop-out window, under `lead` where it has one.
fn elsewhere(n: usize, lead: Option<El>, k: &Kit) -> El {
    let head = lead.map(|lead| {
        row()
            .key("pane-head")
            .center_y()
            .w_full()
            .h(36.0)
            .pl(6.0)
            .fill(k.c.layer_01)
            .child(lead)
    });
    let said = col()
        .role("status")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .center()
        .gap(8.0)
        .child(rune::icon(&icons::POP_OUT, 20.0).color(k.c.icon_faint))
        .child(
            text("This terminal is in its own window")
                .font(k.ty.small)
                .color(k.c.text_muted),
        )
        .child(
            Button::new("Show its window")
                .variant(ButtonVariant::Outline)
                .on_press(move |app: &mut App| app.show_pop_out(n))
                .build(k)
                .key("pane-show-window"),
        );
    col()
        .key("pane-elsewhere")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .radius(k.radius.md)
        .border(1.0, k.c.border_weak)
        .clip_rounded(k.radius.md)
        .children(head)
        .child(said)
}

/// A pop-out window, the slot its key names: its pane in the same frame as on the record.
pub fn popped(app: &App, cx: &mut rune::Cx<App>) -> El {
    let k = collie_desktop_theme::kit(cx.system_dark());
    let mut layer = Vec::new();
    let Some(n) = crate::shell::panes::popped_slot(cx.window_key()) else {
        return rune::el();
    };
    let body = match (app.pane(Side::Popped(n)), app.pop_outs.get(n)) {
        (Some(held), Some(Some(out))) => {
            held.set_scale(cx.env().scale);
            pane_frame(
                app,
                Side::Popped(n),
                framed_out(app, n, out),
                pane_title(out.label.clone(), k),
                k,
                &mut layer,
            )
        }
        _ => rune::el().grow(1.0),
    };
    let root = rune_kit::root(
        col()
            .key("pop-out")
            .w_full()
            .h_full()
            .px(8.0)
            .py(8.0)
            .fill(k.c.bg_base)
            .child(body),
        layer,
    );
    root.on_paste_content(
        move |app: &mut App, pasted: &rune::ClipboardContent, _: &mut Tx| {
            app.paste_into(Side::Popped(n), pasted)
        },
    )
}
