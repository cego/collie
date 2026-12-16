//! The Board drawn: the headline and its filters, the board's own trouble, alerts, then the four
//! Phase columns of cards, in Rune's own look.

use super::cards::{self, CardAction};
use super::model::{self, Column, Placed, column_of, needs_you, not_live_title};
use super::{answers, as_of_said, dialogs};
use crate::pages::archived::project_name;
use crate::record::flow_of;
use crate::shell::Page;
use crate::status::{self, Status};
use crate::{App, flow, icons};
use collie_desktop_chat::attachments::iso_of;
use collie_desktop_chat::glide::smooth;
use collie_desktop_protocol::generated::{
    Decision, Escalation, EscalationOption, GlyphState, LostState, ProjectId, Proposal, State, Task,
};
use rune::{Color, El, Icon, Key, LiveRegion, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Loader, Menu, MenuItem,
    StateColors, Toast, ToastRegion,
};
use serde_json::json;
use std::collections::HashMap;

const LANE_MIN: f32 = 248.0;
const DONE_MIN: f32 = 204.0;
const DIMMED: f32 = 0.38;
const GAP: f32 = 12.0;
const CARD_MIN: f32 = 300.0;
const PAD: f32 = 24.0;

/// The board with its overlays in the window's own layer.
pub fn view_in(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let board = &app.board;
    let placed = model::scoped(&app.machines, app.nav.scope.as_ref(), app.following());
    let ids = card_ids(&placed);
    let room = (board.width - 2.0 * PAD).max(0.0);
    let even = (room - 3.0 * GAP) / 3.7;
    let (lane, last) = if even * 0.7 < DONE_MIN {
        ((room - 3.0 * GAP - DONE_MIN) / 3.0, DONE_MIN)
    } else {
        (even, even * 0.7)
    };
    let lane = lane.max(LANE_MIN);
    let overflows = board.width > 0.0 && 3.0 * (lane + GAP) + last > room + 0.5;

    let mut body = col().key("board-body").w_full().gap(20.0);
    if board.lane.replace(lane) != lane {
        body = body.instant_changes();
    }
    let connecting = !board.flock.heard
        && app.machines.is_empty()
        && board.trouble.is_none()
        && app.ended.is_none();
    if connecting {
        body = body.child(connecting_placeholder(app, k));
    } else {
        let reaching = model::reaching(&app.machines, &board.flock);
        let mut top = col()
            .w_full()
            .gap(10.0)
            .child(header(app, k, &placed, room, layer))
            .children((app.picking() > 0).then(|| filing_bar(app, k)));
        if let Some(said) = model::reaching_said(&reaching, app.offset()) {
            top = top.child(reaching_line(k, said));
        }
        top = top.children(trouble(app, k)).children(alerts(app, k));
        body = body.child(top);
        if placed.is_empty() && reaching.is_empty() {
            body = body.child(
                text("Nothing on the board yet.")
                    .key("board-empty")
                    .font(k.ty.ui)
                    .color(k.c.text_muted),
            );
        }
        let mut lanes = row().key("lanes").gap(GAP).items_start();
        for column in Column::ALL {
            let all: Vec<&Placed<'_>> = placed
                .iter()
                .filter(|p| column_of(p.task) == column)
                .collect();
            let needs = all.iter().filter(|p| needs_you(p.task)).count();
            let mut part = col()
                .key(column.key())
                .role("group")
                .label(format!("{}, {}", column.label(), all.len()))
                .gap(10.0)
                .w(if column == Column::Done { last } else { lane })
                .child(column_heading(k, column, all.len(), needs));
            part = if column == Column::Done {
                part.child(done_list(app, k, &all, &ids))
                    .child(archived(app, k))
            } else if all.is_empty() {
                part.child(
                    text(empty_said(column))
                        .key(format!("{}-empty", column.key()))
                        .font(k.ty.small)
                        .color(k.c.text_faint)
                        .wrap()
                        .w_full(),
                )
            } else {
                part.child(
                    col()
                        .gap(GAP)
                        .w_full()
                        .children(all.iter().map(|p| card(app, k, p, &ids[&p.key], layer))),
                )
            };
            lanes = lanes.child(part);
        }
        if overflows {
            body = body.child(lanes_nav(k, &app.board.lanes_x, lane + GAP));
        }
        let at = app.board.lanes_x.clone();
        body = body.child(
            el().key("lanes-scroll")
                .w_full()
                .scroll_x()
                .on_scroll_offset(move |pos: rune::ScrollPos| at.set(pos.offset[0]))
                .child(lanes),
        );
    }

    let scroll = col()
        .key("board-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .padding(PAD)
        .pt(20.0)
        .scroll(rune::ScrollSpec {
            stick_bottom: false,
        })
        .scroll_anchor()
        .scroll_edge_fade(16.0)
        .on_scroll_offset(scroll_seen(app))
        .on_layout(|app: &mut App, rect: [f32; 4]| {
            if (app.board.width - rect[2]).abs() > 0.5 {
                app.board.width = rect[2];
            }
        })
        .on_press(|app: &mut App| {
            app.gesture(super::clicks::Gesture::Click(
                super::clicks::Landed::Background,
            ))
        })
        .role("main")
        .label("Board")
        .children(app.flow.as_ref().map(|map| {
            flow::flow_map(map, flow_of, App::step_chosen, &Default::default(), None, k)
        }))
        .child(body);
    let scroll = smooth::<App>(scroll, "board-scroll");
    if !board.notices.is_empty() {
        layer.push(notices(app, k));
    }
    dialogs::dialog(app, k, layer);
    col()
        .key("board")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .on_key(|app: &mut App, key: &rune::KeyEvent, _| {
            if key.key != Key::Escape {
                return false;
            }
            let overlay = app.board.dialog.is_some() || app.board.menu.is_some();
            app.gesture(super::clicks::Gesture::Escape {
                overlay,
                typing: false,
            });
            !overlay
        })
        .child(scroll)
}

/// Where this scope's board is scrolled to, kept so returning to the scope returns to it.
fn scroll_seen(app: &App) -> impl Fn(rune::ScrollPos) + 'static {
    let key = app.view_key();
    let seen = app.nav.scroll.clone();
    move |at: rune::ScrollPos| {
        seen.borrow_mut().insert(key.clone(), at.offset[1]);
    }
}
/// Before the core has said anything: that the board is coming.
fn connecting_placeholder(app: &App, k: &Kit) -> El {
    col()
        .w_full()
        .pt(140.0)
        .gap(12.0)
        .items_center()
        .child(collie_desktop_theme::mark(&app.chat.logo, 48.0).mb(4.0))
        .child(Loader::new().size(20.0).build(k).a11y_hidden())
        .child(
            text("Connecting to your Flock…")
                .key("connecting")
                .font(k.ty.ui_medium)
                .color(k.c.text_base)
                .role("status")
                .live_region(LiveRegion::Polite),
        )
        .child(
            text("Each Machine's saved board shows as soon as Desktop reads it.")
                .font(k.ty.small)
                .color(k.c.text_faint),
        )
}

/// Which Machines are still being reached, said quietly over what they last showed.
fn reaching_line(k: &Kit, said: String) -> El {
    row()
        .key("reaching")
        .w_full()
        .gap(8.0)
        .center_y()
        .role("status")
        .label(said.clone())
        .live_region(LiveRegion::Polite)
        .child(Loader::new().size(13.0).build(k).a11y_hidden())
        .child(
            text(said)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .truncate()
                .grow(1.0)
                .shrink()
                .a11y_hidden(),
        )
}
fn filing_bar(app: &App, k: &Kit) -> El {
    let count = app.picking();
    row()
        .key("filing")
        .w_full()
        .center_y()
        .gap(8.0)
        .role("status")
        .label(format!("{count} selected"))
        .child(
            text(format!("{count} selected"))
                .font(k.ty.small_medium)
                .color(k.c.text_muted),
        )
        .child(
            Button::new("Move to Project…")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .on_press(App::file_tasks)
                .build(k)
                .key("file-into"),
        )
        .children(app.selection_has_manager().then(|| {
            Button::new("Send to Project Manager")
                .control_size(ControlSize::Small)
                .on_press(App::send_to_manager)
                .build(k)
                .key("send-to-manager")
        }))
        .child(
            Button::new("Clear")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(App::clear_filing)
                .build(k)
                .key("clear-filing"),
        )
}

/// The Tasks in no Project, as cards, and what to do when there are none.
pub fn unsorted(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let placed = model::unsorted(&app.machines);
    let head = row()
        .w_full()
        .gap(12.0)
        .items_start()
        .child(
            col()
                .grow(1.0)
                .shrink()
                .gap(4.0)
                .child(
                    text("Unsorted")
                        .role("heading")
                        .font(k.ty.body_medium)
                        .color(k.c.text_strong),
                )
                .child(
                    text(
                        "Tasks that belong to no Project yet. Move one with Move to Project…, or \
                         drag its card onto a Project in the sidebar.",
                    )
                    .key("unsorted-note")
                    .font(k.ty.small)
                    .color(k.c.text_muted)
                    .wrap()
                    .w_full(),
                ),
        )
        .child(
            Button::new("New Project")
                .icon(&icons::PLUS)
                .control_size(ControlSize::Small)
                .disabled(app.local_installation().is_none())
                .on_press(App::new_project)
                .build(k)
                .key("unsorted-new-project"),
        );
    let body = if placed.is_empty() {
        let said =
            "Every Task belongs to a Project. New Tasks started outside a Project land here.";
        col()
            .key("unsorted-empty")
            .role("group")
            .label("Everything is filed")
            .w_full()
            .gap(4.0)
            .py(32.0)
            .child(
                text("Everything is filed")
                    .font(k.ty.ui_medium)
                    .color(k.c.text_strong),
            )
            .child(
                text(said)
                    .label(said)
                    .font(k.ty.small)
                    .color(k.c.text_muted),
            )
    } else {
        card_grid(app, k, &placed, layer)
    };
    overlays(app, k, layer);
    crate::pages::common::page(
        "unsorted-page",
        "Unsorted",
        vec![
            head,
            col()
                .w_full()
                .gap(10.0)
                .children(crate::pages::suggested::callouts(app, k))
                .children((app.picking() > 0).then(|| filing_bar(app, k)))
                .child(body),
        ],
    )
}

/// `placed` as cards in as many columns as the page's width fits.
pub fn card_grid(app: &App, k: &Kit, placed: &[Placed<'_>], layer: &mut Vec<El>) -> El {
    let ids = card_ids(placed);
    let columns = if app.board.width > 0.0 {
        (((app.board.width + GAP) / (CARD_MIN + GAP)).floor() as usize).max(1)
    } else {
        3
    };
    grid(
        placed
            .iter()
            .map(|p| card(app, k, p, &ids[&p.key], layer))
            .collect(),
        columns,
    )
    .on_layout(|app: &mut App, rect: [f32; 4]| {
        if (app.board.width - rect[2]).abs() > 0.5 {
            app.board.width = rect[2];
        }
    })
}

fn grid(cards: Vec<El>, columns: usize) -> El {
    let mut rows = col().gap(GAP).w_full();
    let mut cards = cards.into_iter().peekable();
    let mut at = 0;
    while cards.peek().is_some() {
        let line: Vec<El> = cards.by_ref().take(columns).collect();
        rows = rows.child(
            el().key(format!("row-{at}"))
                .w_full()
                .equal_columns(columns)
                .gap(GAP)
                .children(line),
        );
        at += 1;
    }
    rows
}

/// The board's dialogs and what came of its actions, over a page that draws its cards.
pub fn overlays(app: &App, k: &Kit, layer: &mut Vec<El>) {
    if !app.board.notices.is_empty() {
        layer.push(notices(app, k));
    }
    dialogs::dialog(app, k, layer);
}

/// The board, its overlays drawn over it alone.
pub fn view(app: &App, k: &Kit) -> El {
    let mut layer = Vec::new();
    let board = view_in(app, k, &mut layer);
    el().key("board-root")
        .w_full()
        .h_full()
        .child(board.w_full().h_full())
        .children(layer)
}

/// The element id of the card keyed `key`, as the board draws it.
pub(super) fn card_id(app: &App, key: &str) -> Option<String> {
    card_ids(&app.placed()).remove(key)
}

/// Each card's element id: `card-<task id>`, or with its installation where two Machines
/// share a task id.
fn card_ids(placed: &[Placed<'_>]) -> HashMap<String, String> {
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for p in placed {
        *counts.entry(p.task.id.as_str()).or_default() += 1;
    }
    placed
        .iter()
        .map(|p| {
            let id = if counts[p.task.id.as_str()] > 1 {
                format!("card-{}-{}", p.installation, p.task.id)
            } else {
                format!("card-{}", p.task.id)
            };
            (p.key.clone(), id)
        })
        .collect()
}

/// The control the keyboard had as a frame drew it: its key, the card it sits in, and where
/// that card was, so a board update that moves the card can put focus back on the control.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FocusSeen {
    pub key: String,
    pub card: String,
    /// Its column, as `Column::ALL` orders them, and its place in that column.
    pub place: (usize, usize),
}

pub fn focus_seen(app: &App, elements: &[rune::ElementInfo]) -> Option<FocusSeen> {
    let focused = elements.iter().find(|one| one.focused)?;
    let key = focused.key.clone()?;
    let card = focused
        .path
        .split('/')
        .find(|one| one.starts_with("card-"))?;
    let place = placed_at(app, card)?;
    Some(FocusSeen {
        key,
        card: card.to_string(),
        place,
    })
}

/// Where in the board the card drawn as `card` rests: its column and its place in it.
pub fn placed_at(app: &App, card: &str) -> Option<(usize, usize)> {
    let scoped = model::scoped(&app.machines, app.nav.scope.as_ref(), app.following());
    let ids = card_ids(&scoped);
    let at = scoped
        .iter()
        .position(|one| ids.get(&one.key).is_some_and(|id| id == card))?;
    let column = column_of(scoped[at].task);
    let index = scoped[..at]
        .iter()
        .filter(|one| column_of(one.task) == column)
        .count();
    Some((column.rank(), index))
}

fn header(app: &App, k: &Kit, placed: &[Placed<'_>], room: f32, layer: &mut Vec<El>) -> El {
    let tasks: Vec<_> = placed.iter().map(|p| p.task).collect();
    let (said, urgent) = model::headline(&tasks);
    let said = if app.board.flock.heard || !app.machines.is_empty() {
        said
    } else {
        String::new()
    };
    let color = if urgent {
        k.c.warning.fg
    } else {
        k.c.text_base
    };
    row()
        .key("board-header")
        .w_full()
        .flex_wrap()
        .center_y()
        .gap(8.0)
        .children(urgent.then(|| {
            icon(&icons::WARNING, 15.0)
                .color(k.c.warning.fg)
                .a11y_hidden()
        }))
        .child(
            text(said.clone())
                .key("header")
                .font(k.ty.body_medium)
                .color(color)
                .role("status")
                .label(said)
                .live_region(LiveRegion::Polite)
                .wrap()
                .min_w(if room > 0.0 { room.min(280.0) } else { 280.0 })
                .grow(1.0)
                .shrink(),
        )
        .child(filters(app, k, layer))
}

fn toggle(said: &str, on: bool, help: &str, press: fn(&mut App)) -> Button {
    Button::new(said)
        .variant(if on {
            ButtonVariant::Contrast
        } else {
            ButtonVariant::Ghost
        })
        .control_size(ControlSize::Small)
        .expanded(on)
        .help(help)
        .on_press(press)
}

/// Needs you only, Following, and the Projects menu, which scopes the board as the sidebar does.
fn filters(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    const MENU: &str = "projects-filter";
    let (live, _) = model::project_rows(&app.machines);
    let chosen = app.scoped_project().map_or_else(
        || "All Projects".to_string(),
        |(_, project)| project.name.clone(),
    );
    let open = app.board.menu.as_deref() == Some(MENU);
    let trigger = Button::new(chosen)
        .icon(&icons::CHEVRON_DOWN)
        .variant(if app.nav.scope.is_some() {
            ButtonVariant::Contrast
        } else {
            ButtonVariant::Ghost
        })
        .control_size(ControlSize::Small)
        .expanded(open)
        .on_press(|app: &mut App| {
            app.board.menu = (app.board.menu.as_deref() != Some(MENU)).then(|| MENU.to_string());
        })
        .build(k)
        .key(MENU);
    let mut menu = Menu::new("projects-menu")
        .trigger(trigger)
        .open(open)
        .placement(rune_kit::Placement::BottomEnd)
        .on_close(|app: &mut App| app.board.menu = None)
        .item(
            MenuItem::new("All Projects").on_select_tx(|app: &mut App, tx| {
                app.board.menu = None;
                app.open_scope(None, tx);
            }),
        );
    for one in &live {
        let scope = one.scope();
        menu = menu.item(MenuItem::new(one.project.name.clone()).on_select_tx(
            move |app: &mut App, tx| {
                app.board.menu = None;
                app.open_scope(Some(scope.clone()), tx);
            },
        ));
    }
    row()
        .key("filters")
        .flex_wrap()
        .shrink()
        .gap(6.0)
        .center_y()
        .child(
            toggle(
                "Needs you only",
                app.board.needs_only,
                "Dim everything that does not need you",
                |app| app.board.needs_only ^= true,
            )
            .build(k)
            .key("needs-only"),
        )
        .child(
            toggle(
                "Following",
                app.following(),
                "Show only the Tasks you follow, in this scope",
                App::toggle_following,
            )
            .build(k)
            .key("following"),
        )
        .child(menu.build(k, layer))
}

/// Back and More columns, where the columns are wider than the board: each steps to the start
/// of the column before or after where the columns rest.
fn lanes_nav(k: &Kit, at: &std::rc::Rc<std::cell::Cell<f32>>, step: f32) -> El {
    let to = |said: &str, key: &str, forward: bool| {
        let at = at.clone();
        Button::new(said)
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .on_press_tx(move |_: &mut App, tx| {
                let x = at.get();
                let column = if forward {
                    ((x + 0.5) / step).floor() + 1.0
                } else {
                    ((x - 0.5) / step).ceil() - 1.0
                };
                tx.scroll_to_x("lanes-scroll", column.max(0.0) * step);
            })
            .build(k)
            .key(key.to_string())
    };
    row()
        .key("lanes-nav")
        .w_full()
        .flex_wrap()
        .gap(6.0)
        .center_y()
        .child(to("Back", "lanes-back", false))
        .child(el().grow(1.0))
        .child(to("More columns", "lanes-more", true))
}

fn empty_said(column: Column) -> &'static str {
    match column {
        Column::Planning => "Nothing is being planned.",
        Column::Building => "Collie is not building anything here.",
        Column::Review => "Nothing is waiting for your review.",
        Column::Done => "Nothing has finished here yet.",
    }
}

/// Done as a quiet list under day headings, newest first, unseen Tasks' days ahead of the rest; a
/// run of the same name and Project folds into one row.
fn done_list(app: &App, k: &Kit, done: &[&Placed<'_>], ids: &HashMap<String, String>) -> El {
    let now = app.board.now();
    let fixed = app.board.utc_offset.map(i64::from);
    let offset = move |ms: f64| fixed.unwrap_or_else(|| crate::record::when::local_offset(ms));
    let ended = |p: &Placed<'_>| p.task.ended.unwrap_or(p.task.at);
    let unseen = |p: &Placed<'_>| p.task.unseen == Some(true);
    let mut done = done.to_vec();
    done.sort_by(|a, b| {
        unseen(b)
            .cmp(&unseen(a))
            .then(ended(b).total_cmp(&ended(a)))
    });
    let mut days: Vec<(String, bool, Vec<&Placed<'_>>)> = Vec::new();
    for p in done {
        let day = crate::record::when::day_at(ended(p), now, offset);
        let day = if unseen(p) {
            format!("Unseen · {day}")
        } else {
            day
        };
        match days.last_mut() {
            Some((last, _, rows)) if *last == day => rows.push(p),
            _ => days.push((day, unseen(p), vec![p])),
        }
    }
    let mut list = col().key("done-list").gap(2.0).w_full();
    for (at, (day, unseen, rows)) in days.into_iter().enumerate() {
        list = list.child(
            text(day.clone())
                .key(format!("done-day-{at}"))
                .role("heading")
                .label(day)
                .font(k.ty.small_medium)
                .color(k.c.text_faint)
                .pt(if at == 0 { 0.0 } else { 8.0 })
                .pl(8.0),
        );
        for same in rows
            .chunk_by(|a, b| a.task.name == b.task.name && a.task.project_id == b.task.project_id)
        {
            if let [one] = same {
                list = list.child(done_row(app, k, one, ids, now, &offset));
                continue;
            }
            let fold = format!(
                "done-fold-{}",
                ids[&same[0].key].trim_start_matches("card-")
            );
            let open = app.board.done_open.contains(&fold);
            let (name, when) = (&same[0].task.name, ended_said(same[0], now, &offset));
            let project = project_of(app, same[0].task);
            let seen = if unseen { ", unseen" } else { "" };
            let mut said = vec![format!(
                "{name}, {} times{seen}, the last {when}",
                same.len()
            )];
            if app.nav.scope.is_none()
                && let Some(project) = &project
            {
                said.push(project.clone());
            }
            let toggled = fold.clone();
            let line = row()
                .grow(1.0)
                .min_w(0.0)
                .gap(8.0)
                .center_y()
                .children(project.map(|name| project_dot(k, &fold, name)))
                .child(done_title(k, name, unseen))
                .child(
                    text(format!("×{}", same.len()))
                        .font(k.ty.small_medium)
                        .color(k.c.text_muted),
                )
                .child(
                    icon(
                        if open {
                            &icons::CHEVRON_DOWN
                        } else {
                            &icons::CHEVRON_RIGHT
                        },
                        14.0,
                    )
                    .color(k.c.icon_muted),
                )
                .child(done_time(
                    k,
                    same[0].task,
                    crate::record::when::time_at(ended(same[0]), offset(ended(same[0]))),
                ));
            let head = Button::new(said.join(" · "))
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .expanded(open)
                .label_with(move |_, _| line)
                .on_press(move |app: &mut App| {
                    if !app.board.done_open.remove(&toggled) {
                        app.board.done_open.insert(toggled.clone());
                    }
                })
                .build(k)
                .w_full()
                .min_w(0.0)
                .key(fold.clone());
            let head = if !open && same.iter().any(|p| refocused(app, &ids[&p.key])) {
                takes_focus(head, fold)
            } else {
                head
            };
            list = list.child(if app.board.needs_only {
                head.opacity(DIMMED)
            } else {
                head
            });
            if open {
                list = list.children(
                    same.iter()
                        .map(|p| done_row(app, k, p, ids, now, &offset).pl(16.0)),
                );
            }
        }
    }
    list
}

/// Whether the keyboard is waiting to come back to a control of the card `watched`.
fn refocused(app: &App, watched: &str) -> bool {
    app.board.refocus.as_ref().is_some_and(|asked| {
        asked == watched
            || asked
                .strip_prefix(watched)
                .is_some_and(|rest| rest.starts_with('-'))
    })
}

fn takes_focus(el: El, key: String) -> El {
    el.on_layout_tx(move |app: &mut App, _, tx| {
        app.board.refocus = None;
        tx.focus_when_shown(key.clone(), true);
    })
}

fn ended_said(p: &Placed<'_>, now: f64, offset: &dyn Fn(f64) -> i64) -> String {
    let task = p.task;
    let at = iso_of(task.ended.unwrap_or(task.at));
    format!(
        "{} {}",
        ending(task),
        crate::record::when::when_at(&at, now, offset)
    )
}

fn ending(task: &Task) -> String {
    if let Some(target) = task.target.as_ref().filter(|t| t.reverted.is_some()) {
        return format!("Reverted on {}", target.branch);
    }
    match task.state {
        _ if task.landed => "Landed".into(),
        State::Failed => "Failed".into(),
        State::Stopped => "Stopped".into(),
        State::Abandoned => "Abandoned".into(),
        _ => "Finished".into(),
    }
}

fn done_title(k: &Kit, name: &str, unseen: bool) -> El {
    let (font, ink) = if unseen {
        (k.ty.small_medium, k.c.text_strong)
    } else {
        (k.ty.small, k.c.text_base)
    };
    text(name.to_string())
        .font(font)
        .color(ink)
        .truncate()
        .help_when_truncated(name.to_string())
        .grow(1.0)
        .shrink()
        .min_w(0.0)
}

/// When a Done row ended: just `time` when it Landed, else how it ended too.
fn done_time(k: &Kit, task: &Task, time: String) -> El {
    let reverted = task.target.as_ref().is_some_and(|t| t.reverted.is_some());
    let said = if task.landed && !reverted {
        time
    } else {
        format!("{} {time}", ending(task))
    };
    text(said).font(k.ty.small).color(k.c.text_faint)
}

fn project_of(app: &App, task: &Task) -> Option<String> {
    task.project_id
        .as_ref()
        .and_then(|id| id.as_ref())
        .and_then(|id| project_name(app, id))
}

fn project_dot(k: &Kit, key: &str, name: String) -> El {
    el().key(format!("{key}-project"))
        .w(7.0)
        .h(7.0)
        .radius(3.5)
        .fill(k.c.text_faint)
        .label(name.clone())
        .help(name)
}

fn done_row(
    app: &App,
    k: &Kit,
    p: &Placed<'_>,
    ids: &HashMap<String, String>,
    now: f64,
    offset: &dyn Fn(f64) -> i64,
) -> El {
    let task = p.task;
    let project = project_of(app, task);
    let mut said = vec![task.name.clone(), ended_said(p, now, offset)];
    if app.nav.scope.is_none()
        && let Some(project) = &project
    {
        said.push(project.clone());
    }
    let opens = p.key.clone();
    let watched = &ids[&p.key];
    let key = format!("done-{}", watched.trim_start_matches("card-"));
    let at = task.ended.unwrap_or(task.at);
    let time = crate::record::when::time_at(at, offset(at));
    let line = row()
        .grow(1.0)
        .min_w(0.0)
        .gap(8.0)
        .center_y()
        .children(project.map(|name| project_dot(k, &key, name)))
        .child(done_title(k, &task.name, task.unseen == Some(true)))
        .child(done_time(k, task, time));
    let row = Button::new(said.join(" · "))
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .label_with(move |_, _| line)
        .on_press(move |app: &mut App| app.open_card(&opens))
        .build(k)
        .w_full()
        .min_w(0.0)
        .key(key.clone());
    let row = if refocused(app, watched) {
        takes_focus(row, key)
    } else {
        row
    };
    if app.board.needs_only && !needs_you(task) {
        row.opacity(DIMMED)
    } else {
        row
    }
}

fn callout(
    k: &Kit,
    key: String,
    glyph: &'static Icon,
    tone: Color,
    title: String,
    description: String,
    action: Option<El>,
) -> El {
    let words = col()
        .grow(1.0)
        .shrink()
        .gap(2.0)
        .child(
            text(title.clone())
                .font(k.ty.ui_medium)
                .color(k.c.text_base)
                .wrap()
                .w_full(),
        )
        .children((!description.is_empty()).then(|| {
            text(description.clone())
                .font(k.ty.ui)
                .color(k.c.text_muted)
                .wrap()
                .w_full()
        }));
    row()
        .key(key)
        .role("alert")
        .label(title)
        .description(description)
        .w_full()
        .items_start()
        .gap(10.0)
        .padding(12.0)
        .radius(8.0)
        .fill(k.alpha(k.c.warning.bg, 0.45))
        .border(1.0, k.alpha(k.c.warning.border, 0.55))
        .child(
            el().size(16.0, 18.0)
                .center()
                .child(icon(glyph, 16.0).color(tone))
                .a11y_hidden(),
        )
        .child(words)
        .children(action)
}

/// The board's own subscription in trouble, or ended.
fn trouble(app: &App, k: &Kit) -> Vec<El> {
    let retry = |k: &Kit| {
        Button::new("Retry now")
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .on_press(App::retry_flock)
            .build(k)
            .key("retry-now")
    };
    if let Some(trouble) = &app.board.trouble {
        let seconds = ((trouble.at - app.board.now()) / 1000.0).ceil();
        let when = if seconds > 0.0 {
            format!("Trying again in {seconds} s.")
        } else {
            "Trying again now.".to_string()
        };
        return vec![callout(
            k,
            "retrying".into(),
            &icons::REFRESH,
            k.c.warning.fg,
            "Desktop is reconnecting to its Flock; showing what it last had".into(),
            format!("{}. {when}", trouble.said),
            Some(retry(k)),
        )];
    }
    match &app.ended {
        Some(why) => vec![callout(
            k,
            "flock-ended".into(),
            &icons::REFRESH,
            k.c.warning.fg,
            "Desktop stopped hearing from its Flock; showing what it last had".into(),
            why.trim_end_matches('.').to_string(),
            Some(retry(k)),
        )],
        None => Vec::new(),
    }
}

fn alerts(app: &App, k: &Kit) -> Vec<El> {
    let mut all = Vec::new();
    if let Some(expires) = app.renew_by() {
        all.push(callout(
            k,
            "renew-gitlab".into(),
            &icons::KEY,
            k.c.warning.fg,
            format!("The GitLab token expires on {expires}"),
            "Make a new one and Renew it, and every Machine gets it.".into(),
            Some(
                Button::new("Renew")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .on_press(|app: &mut App| app.open_page(Page::Settings))
                    .build(k)
                    .key("renew"),
            ),
        ));
    }
    for (profile, lost) in app.board.flock.lost.iter() {
        let glyph = match lost.state {
            LostState::Unreachable => &icons::UNPLUG,
            LostState::Sso | LostState::SshLogin => &icons::KEY,
            LostState::NoCollie | LostState::UpdateDesktop => &icons::WARNING,
        };
        let action = match lost.state {
            LostState::NoCollie => {
                let machine = profile.to_string();
                Some(
                    Button::new("Onboard")
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .on_press(move |app: &mut App| app.onboard_on(&machine, None))
                        .build(k)
                        .key(format!("onboard-{profile}")),
                )
            }
            LostState::SshLogin => Some(
                Button::new(if app.board.logging_in {
                    "Logging in…"
                } else {
                    "Log in"
                })
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .disabled(app.board.logging_in)
                .on_press(|app: &mut App| app.kssh_login())
                .build(k)
                .key(format!("kssh-login-{profile}")),
            ),
            _ => None,
        };
        let said = match (&lost.state, &app.board.login_refused) {
            (LostState::SshLogin, Some(why)) => why.clone(),
            _ => lost.reason.clone(),
        };
        all.push(callout(
            k,
            format!("lost-{profile}"),
            glyph,
            k.c.warning.fg,
            not_live_title(&lost.state, &lost.name),
            said,
            action,
        ));
    }
    all
}

/// A column's name, how many cards it holds, and how many of those need the human, in amber.
fn column_heading(k: &Kit, column: Column, count: usize, needs: usize) -> El {
    let mut heading = row()
        .h(28.0)
        .gap(8.0)
        .center_y()
        .child(
            text(column.label())
                .font(k.ty.ui_medium)
                .color(k.c.text_base)
                .a11y_hidden(),
        )
        .child(
            el().px(6.0)
                .h(18.0)
                .radius(9.0)
                .fill(k.c.layer_02)
                .center()
                .a11y_hidden()
                .child(
                    text(count.to_string())
                        .font(k.ty.text_xsmall_medium)
                        .color(k.c.text_muted),
                ),
        );
    if column == Column::Planning {
        heading = heading.child(rune::spacer()).child(
            IconButton::new(&icons::PLUS)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label("New Task")
                .help("New Task")
                .on_press(App::open_new_task)
                .build(k)
                .key("planning-new-task"),
        );
    }
    if needs > 0 {
        let said = format!("{needs} need{} you", if needs == 1 { "s" } else { "" });
        heading = heading.child(
            text(said.clone())
                .key(format!("{}-needs", column.key()))
                .role("status")
                .label(said)
                .font(k.ty.small_medium)
                .color(k.c.warning.fg),
        );
    }
    heading
}

/// A fold's own title, quieter than a section's.
pub(crate) fn fold_title(k: &Kit, title: &str) -> El {
    text(title.to_string())
        .font(k.ty.small_medium)
        .color(k.c.text_muted)
        .a11y_hidden()
}

/// Where the Tasks that left Finished went: the Archived page, filtered to the scope's Project.
fn archived(app: &App, k: &Kit) -> El {
    let project = app.nav.scope.as_ref().map(|scope| ProjectId {
        installation: scope.installation.clone(),
        id: scope.id.clone(),
    });
    Button::new("Archived Tasks")
        .icon(&icons::ARCHIVE)
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .help("Finished Tasks that left Done, and how each ended")
        .on_press(move |app: &mut App| app.open_archived(project.clone()))
        .build(k)
        .self_start()
        .key("finished-archived")
}

/// A row that opens and closes what follows it, with a chevron that says which.
pub(crate) fn disclosure(
    k: &Kit,
    key: &str,
    title: El,
    label: String,
    open: bool,
    toggle: impl Fn(&mut App) + 'static,
) -> El {
    let chevron = if open {
        &icons::CHEVRON_DOWN
    } else {
        &icons::CHEVRON_RIGHT
    };
    row()
        .key(key.to_string())
        .role("button")
        .label(label)
        .expanded(open)
        .focusable(true)
        .focus_ring(2.0, 1.0, k.c.border_focus)
        .gap(6.0)
        .h(28.0)
        .pl(4.0)
        .pr(10.0)
        .radius(6.0)
        .center_y()
        .hover(k.c.hover)
        .on_press(toggle)
        .child(icon(chevron, 14.0).color(k.c.icon_muted).a11y_hidden())
        .child(title)
}
fn dot(k: &Kit, state: &GlyphState) -> El {
    status::glyph(Status::of_step(state), 13.0, k)
}

/// A small soft pill: a card's state, or Unseen.
pub(super) fn pill(
    k: &Kit,
    key: &str,
    said: &str,
    tone: Option<&StateColors>,
    lead: Option<El>,
) -> El {
    let (fill, ink) = match tone {
        Some(tone) => (tone.bg, tone.fg),
        None => (k.c.layer_02, k.c.text_muted),
    };
    row()
        .key(key.to_string())
        .h(18.0)
        .px(6.0)
        .gap(4.0)
        .radius(4.0)
        .fill(fill)
        .center()
        .children(lead)
        .child(
            text(said.to_string())
                .font(k.ty.small_medium)
                .color(ink)
                .a11y_hidden(),
        )
}

/// A card action as this board does it, or none where Desktop has no way to yet.
pub(crate) fn label_of(action: &CardAction, primary: bool) -> Option<String> {
    Some(match action {
        CardAction::GoToTab => (if primary {
            "Go to pane"
        } else {
            "Go to its terminals"
        })
        .into(),
        CardAction::OpenTask => "Open the Task".into(),
        CardAction::HandToCollie => "Hand to Collie".into(),
        CardAction::ChatAboutTask => "Chat about this Task".into(),
        CardAction::CheckOutput => "Check output…".into(),
        CardAction::Attach => "Attach files…".into(),
        CardAction::Steer => "Steer…".into(),
        CardAction::OpenMr { mr, named } => {
            mr.url()?;
            cards::open_mr_label(mr, primary, named.as_deref())
        }
        CardAction::ApproveMr { tag, .. } => format!("Open {tag} to approve"),
        CardAction::Offer(offer) => offer.unavailable.as_ref().map_or_else(
            || offer.title.clone(),
            |why| format!("{} — {why}", offer.title),
        ),
        CardAction::ReleaseSet => "Release set…".into(),
        CardAction::Offers => "What it offers…".into(),
        CardAction::Resume => (if primary { "Resume" } else { "Resume run" }).into(),
        CardAction::FollowUp => "Follow-up run".into(),
        CardAction::Hold { set } => (if *set { "Hold run" } else { "Release hold" }).into(),
        CardAction::Stop => "Stop run".into(),
        CardAction::Dispose {
            disposition, named, ..
        } => cards::dispose_label(*disposition, named.as_deref()),
        CardAction::Acknowledge => (if primary { "Acknowledge" } else { "Mark seen" }).into(),
        CardAction::Archive => "Archive".into(),
    })
}

pub(crate) fn recovery_list(k: &Kit, key: String, lines: Vec<String>) -> El {
    col()
        .key(key)
        .role("list")
        .label("Recovery history")
        .gap(2.0)
        .w_full()
        .children(lines.into_iter().map(|line| {
            text(line.clone())
                .role("listitem")
                .label(line)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .wrap()
                .w_full()
        }))
}

pub(crate) fn escalation_options(
    escalation: &Escalation,
    installation: Option<String>,
    card_key: Option<String>,
    key_prefix: &str,
    live: bool,
    k: &Kit,
) -> El {
    let c = &k.c;
    let is_recommended = |opt: &EscalationOption| {
        opt.recommended == Some(true) || escalation.recommended.as_deref() == Some(opt.id.as_str())
    };
    let mut ordered: Vec<&EscalationOption> = escalation
        .options
        .iter()
        .filter(|opt| is_recommended(opt))
        .collect();
    ordered.extend(escalation.options.iter().filter(|opt| !is_recommended(opt)));
    let proposal_id = escalation.proposal.clone();
    let hash = escalation.hash.clone();
    let option_rows: Vec<El> = ordered
        .into_iter()
        .map(|opt| {
            let recommended = is_recommended(opt);
            let button_text = if recommended {
                format!("{} (Recommended)", opt.title)
            } else {
                opt.title.clone()
            };
            let accessible = if recommended {
                format!("{} (Recommended): {}", opt.title, opt.detail)
            } else {
                format!("{}: {}", opt.title, opt.detail)
            };
            let inst = installation.clone();
            let ck = card_key.clone();
            let prop = proposal_id.clone();
            let h = hash.clone();
            let opt_id = opt.id.clone();
            let variant = if recommended {
                ButtonVariant::Contrast
            } else {
                ButtonVariant::Outline
            };
            col()
                .gap(2.0)
                .w_full()
                .child(
                    small_button(button_text, variant)
                        .disabled(!live)
                        .on_press(move |app: &mut App| {
                            let target = inst.clone().or_else(|| {
                                ck.as_deref().and_then(|k| {
                                    app.placed_by(k).map(|p| p.installation.to_string())
                                })
                            });
                            if let Some(target) = target {
                                app.act(
                                    &target,
                                    json!({
                                        "_tag": "Confirm",
                                        "proposal": prop,
                                        "hash": h,
                                        "option": opt_id,
                                    }),
                                    None,
                                );
                            }
                        })
                        .build(k)
                        .key(format!(
                            "{key_prefix}-opt-{}-{}",
                            escalation.proposal, opt.id
                        ))
                        .label(accessible),
                )
                .child(
                    text(opt.detail.clone())
                        .font(k.ty.small)
                        .color(c.text_muted)
                        .wrap()
                        .w_full(),
                )
        })
        .collect();
    let decl_inst = installation;
    let decl_ck = card_key;
    let decl_prop = proposal_id;
    let decl_hash = hash;
    col()
        .key(format!("{key_prefix}-{}", escalation.proposal))
        .role("group")
        .label(escalation.question.clone())
        .gap(8.0)
        .w_full()
        .child(
            text(escalation.question.clone())
                .font(k.ty.ui_medium)
                .color(c.text_base)
                .wrap()
                .w_full(),
        )
        .children(option_rows)
        .child(
            row().child(
                small_button("Decline".into(), ButtonVariant::Ghost)
                    .disabled(!live)
                    .on_press(move |app: &mut App| {
                        let target = decl_inst.clone().or_else(|| {
                            decl_ck
                                .as_deref()
                                .and_then(|k| app.placed_by(k).map(|p| p.installation.to_string()))
                        });
                        if let Some(target) = target {
                            app.act(
                                &target,
                                json!({
                                    "_tag": "Decline",
                                    "proposal": decl_prop,
                                    "hash": decl_hash,
                                }),
                                None,
                            );
                        }
                    })
                    .build(k)
                    .key(format!("{key_prefix}-decline-{}", escalation.proposal))
                    .label(format!("Decline: {}", escalation.question)),
            ),
        )
}

pub(crate) fn proposed(proposal: &Proposal, key: String, id: &str, live: bool, k: &Kit) -> El {
    if let Some(escalation) = proposal
        .escalation
        .as_ref()
        .filter(|esc| !esc.options.is_empty() && esc.answered.is_none())
    {
        return escalation_options(escalation, None, Some(key), "esc", live, k);
    }
    let c = &k.c;
    let actions = proposal.actions.iter().enumerate().map(|(at, action)| {
        let said = format!("{} {}", if action.allowed { "✓" } else { "?" }, action.text);
        text(said.clone())
            .key(format!("proposal-action-{at}"))
            .label(format!(
                "{}, {}",
                action.text,
                if action.allowed {
                    "allowed now"
                } else {
                    "needs your yes"
                }
            ))
            .font(k.ty.small)
            .color(if action.allowed {
                c.text_muted
            } else {
                c.text_base
            })
            .truncate()
            .help_when_truncated(said)
            .w_full()
    });
    col()
        .key("proposal")
        .gap(8.0)
        .w_full()
        .child(
            text(proposal.text.clone())
                .font(k.ty.ui_medium)
                .color(c.text_base)
                .wrap()
                .max_lines(2)
                .w_full(),
        )
        .children(actions)
        .child(
            row().child(
                small_button("Review…".into(), ButtonVariant::Contrast)
                    .disabled(!live)
                    .on_press(move |app: &mut App| app.review(&key))
                    .build(k)
                    .key(format!("{id}-review")),
            ),
        )
}

fn small_button(label: String, variant: ButtonVariant) -> Button {
    Button::new(label)
        .variant(variant)
        .control_size(ControlSize::Small)
}

/// A Task's actions in the card menu's groups, its open state kept as `menu_key`; the Task's
/// page draws the same menu in its header.
pub(crate) fn card_menu(
    app: &App,
    k: &Kit,
    p: &Placed<'_>,
    id: &str,
    menu_key: String,
    layer: &mut Vec<El>,
) -> El {
    let task = p.task;
    let key = p.key.clone();
    let live = p.as_of.is_none();
    let notes = cards::offer_notes(task);
    let noted = |action: &CardAction| {
        matches!(action, CardAction::Offer(offer)
            if notes.iter().any(|(_, why, titles)|
                offer.unavailable.as_ref() == Some(why) && titles.contains(&offer.title)))
    };
    let menu_actions: Vec<(CardAction, String)> = cards::card_actions(task)
        .into_iter()
        .chain(cards::disposition_actions(task))
        .filter(|a| !noted(a))
        .filter_map(|a| label_of(&a, false).map(|l| (a, l)))
        .collect();
    let open = app.board.menu.as_deref() == Some(menu_key.as_str());
    let trigger = IconButton::new(&icons::MORE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(format!("Actions for {}", task.name))
        .help("Actions")
        .expanded(open)
        .on_press(move |app: &mut App| {
            app.board.menu = if app.board.menu.as_deref() == Some(menu_key.as_str()) {
                None
            } else {
                app.watch_done_days();
                Some(menu_key.clone())
            }
        })
        .build(k)
        .key(format!("{id}-menu"));
    let mut menu = Menu::new(format!("{id}-actions"))
        .trigger(trigger)
        .open(open)
        .placement(rune_kit::Placement::BottomEnd)
        .on_close(|app: &mut App| app.board.menu = None);
    let item_of = |action: CardAction, label: String| {
        let key = key.clone();
        let item = MenuItem::new(label)
            .danger(action == CardAction::Stop)
            .disabled(
                (!live
                    && !matches!(
                        action,
                        CardAction::OpenMr { .. } | CardAction::ApproveMr { .. }
                    ))
                    || matches!(&action, CardAction::Offer(offer) if offer.unavailable.is_some()),
            );
        let item = if action == CardAction::Archive {
            item.description(format!(
                "It leaves Done now instead of after {}.",
                app.pages.archived.days()
            ))
        } else {
            item
        };
        if action == CardAction::Attach {
            item.on_select_tx(move |app: &mut App, tx| {
                app.attach_to(&key);
                collie_desktop_chat::chat::pick(app, tx);
            })
        } else {
            let trigger = format!("{id}-menu");
            item.on_select(move |app: &mut App| {
                app.do_action(&key, &action);
                if action == CardAction::GoToTab {
                    app.opened_from_board(trigger.clone());
                }
            })
        }
    };
    let (mut report_open, mut report_rest) =
        crate::record::reports::report_menu(task, p.installation);
    let mut first = true;
    for group in cards::MenuGroup::ALL {
        let (mut items, mut after): (Vec<MenuItem>, Vec<MenuItem>) = (Vec::new(), Vec::new());
        for (action, label) in menu_actions.iter().cloned() {
            if cards::MenuGroup::of(&action) != group {
                continue;
            }
            if action == CardAction::Offers {
                after.push(item_of(action, label));
            } else {
                items.push(item_of(action, label));
            }
        }
        let lines: &[(String, String, Vec<String>)] = if group == cards::MenuGroup::Offers {
            &notes
        } else {
            &[]
        };
        if group == cards::MenuGroup::Open {
            if answers::card_question(task, p.installation, &app.board.answering)
                .is_some_and(|asked| asked.in_menu)
            {
                let ask = key.clone();
                items.insert(
                    0,
                    MenuItem::new("Answer…")
                        .disabled(!live)
                        .on_select(move |app: &mut App| {
                            app.board.menu = None;
                            app.answer_questions(&ask);
                        }),
                );
            }
            items.extend(report_open.take());
        }
        if group == cards::MenuGroup::Last {
            let picked = app.picked_for_filing(&key);
            let pick = key.clone();
            items.insert(
                0,
                MenuItem::new(if picked {
                    "Deselect from filing"
                } else {
                    "Select for filing"
                })
                .on_select(move |app: &mut App| app.select_for_filing(&pick)),
            );
            let moved = key.clone();
            items.insert(
                1,
                MenuItem::new("Move to Project…")
                    .on_select(move |app: &mut App| app.move_card(&moved)),
            );
            let send = key.clone();
            items.insert(
                0,
                MenuItem::new("Send to…").on_select(move |app: &mut App| app.send_card_to(&send)),
            );
            items.append(&mut report_rest);
            if let Some(linear) = &task.linear {
                let url = linear.url.clone();
                items.push(
                    MenuItem::new(format!("Open {} in Linear", linear.identifier)).on_select(
                        move |app: &mut App| {
                            app.board.menu = None;
                            app.open_link(url.clone());
                        },
                    ),
                );
            }
            let details = key.clone();
            items.push(
                MenuItem::new("Details").on_select(move |app: &mut App| app.open_details(&details)),
            );
        }
        if items.is_empty() && after.is_empty() && lines.is_empty() {
            continue;
        }
        if !first {
            menu = menu.separator();
        }
        first = false;
        if let Some(heading) = group.heading() {
            menu = menu.group_label(heading);
        }
        for item in items {
            menu = menu.item(item);
        }
        for (line, _, _) in lines {
            menu = menu.group_label(line.clone());
        }
        for item in after {
            menu = menu.item(item);
        }
    }
    menu.build(k, layer)
}

/// A Task's state chip: Needs you and why, washed amber, else its state in its own tone.
pub(crate) fn state_chip(k: &Kit, task: &Task, id: &str) -> El {
    let needs = needs_you(task);
    let state = Status::of_task(task);
    let approval = cards::active_approval(task);
    let said = if let Some(approval) = approval {
        cards::approval_wait_label(approval)
    } else if needs {
        format!("Needs you · {}", cards::needs_why(task))
    } else {
        cards::card_state_label(task)
    };
    let mine = approval.is_some_and(|a| a.mine == Some(true));
    pill(
        k,
        "state",
        &said,
        if needs || mine {
            Some(&k.c.warning)
        } else {
            status::soft(k, state.tone())
        },
        Some(
            status::glyph(state, 12.0, k)
                .key(format!("{id}-state"))
                .label(state.label()),
        ),
    )
    .role("status")
    .label(said)
    .shrink()
}

/// A Flow strip's glyphs: the Run's, done Steps folded past ten, then the release's.
pub(crate) fn flow_glyphs(k: &Kit, strip: &cards::CardFlow, id: &str) -> El {
    let c = &k.c;
    row()
        .gap(2.0)
        .center_y()
        .a11y_hidden()
        .children(strip.run.iter().enumerate().map(|(at, (g, folded))| {
            let glyph = dot(k, &g.state).key(format!("{id}-flow-{at}"));
            match folded {
                Some(n) => row()
                    .gap(3.0)
                    .center_y()
                    .child(glyph)
                    .child(text(format!("{n}")).font(k.ty.small).color(c.text_faint)),
                None => glyph.help(g.title.clone()),
            }
        }))
        .children((!strip.release.is_empty()).then(|| {
            let after = strip.run.len();
            row().gap(2.0).ml(6.0).center_y().children(
                strip
                    .release
                    .iter()
                    .enumerate()
                    .map(|(at, g)| dot(k, &g.state).key(format!("{id}-flow-{}", after + at))),
            )
        }))
}

fn card(app: &App, k: &Kit, p: &Placed<'_>, id: &str, layer: &mut Vec<El>) -> El {
    let task = p.task;
    let key = p.key.clone();
    let live = p.as_of.is_none();
    let selected = app
        .chat
        .about
        .as_ref()
        .is_some_and(|about| about.machine == p.machine && about.task == task.id);
    let c = &k.c;

    let menu = card_menu(app, k, p, id, key.clone(), layer);

    let needs = needs_you(task);
    let project = task
        .project_id
        .as_ref()
        .and_then(Option::as_ref)
        .and_then(|id| project_name(app, id));
    let top = row()
        .key("top")
        .w_full()
        .gap(8.0)
        .center_y()
        .child(state_chip(k, task, id))
        .child(
            row()
                .key("project")
                .gap(6.0)
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .children(project.map(|name| {
                    row()
                        .gap(6.0)
                        .center_y()
                        .min_w(0.0)
                        .shrink()
                        .child(el().w(7.0).h(7.0).radius(3.5).fill(c.text_faint))
                        .child(
                            text(name.clone())
                                .font(k.ty.small)
                                .color(c.text_muted)
                                .truncate()
                                .shrink(),
                        )
                        .label(name)
                })),
        )
        .child(el().mr(-4.0).child(menu));
    let title = {
        // The name always opens its record, a saved card's too, as stable's does.
        let opens = key.clone();
        el().key(format!("{id}-name"))
            .w_full()
            .radius(4.0)
            .hover(c.hover)
            .cursor(rune::Cursor::Pointer)
            .focusable(true)
            .focus_ring(2.0, 0.0, c.border_focus)
            .role("button")
            .label(task.name.clone())
            .on_press(move |app: &mut App| app.open_card(&opens))
            .child(
                text(task.name.clone())
                    .key("name")
                    .font(k.ty.ui_medium)
                    .color(c.text_strong)
                    .wrap()
                    .max_lines(2)
                    .w_full()
                    .a11y_hidden(),
            )
    };

    let (fill, edge) = if needs {
        // Opaque, so the card's shadow does not show through its wash.
        (
            collie_desktop_theme::flat(c.warning.bg.alpha(0.5), c.surface_raised),
            k.alpha(c.warning.border, 0.7),
        )
    } else {
        (c.surface_raised, c.border_weak)
    };
    let latest_report = crate::record::reports::CardReport::of(task);
    let sentence = super::model::sentence_at(task, app.board.now());
    let narrative = crate::record::reports::concise(
        latest_report
            .as_ref()
            .map_or(sentence.as_str(), |report| report.summary.as_str()),
    );
    let watched = id.to_string();
    let mut card = col()
        .w_full()
        .min_w(0.0)
        .gap(8.0)
        .px(12.0)
        .py(12.0)
        .radius(10.0)
        .fill(fill)
        .border(
            if selected { 1.5 } else { 1.0 },
            if selected { c.border_focus } else { edge },
        )
        // A card sits a step above the board it is laid on.
        .shadow(1.0, 3.0, c.black.alpha(if k.dark { 0.3 } else { 0.07 }))
        .hover(c.surface_hover)
        .focus_ring(2.0, 2.0, c.border_focus)
        .child(top)
        .child(title);

    let asks = |key: &str, said: Option<String>| {
        col()
            .key(key.to_string())
            .gap(8.0)
            .w_full()
            .children(said.map(|said| {
                text(said)
                    .font(k.ty.ui_medium)
                    .color(c.text_base)
                    .wrap()
                    .max_lines(2)
                    .w_full()
            }))
    };
    let asked = answers::card_question(task, p.installation, &app.board.answering);
    let questioned = asked.is_some();
    if let Some(asked) = asked {
        let mut block = asks("question", asked.text);
        for receipt in asked.receipts {
            let mut line = row().w_full().gap(8.0).center_y().child(
                col().grow(1.0).shrink().min_w(0.0).child(
                    text(format!("{} · {}", receipt.choice, receipt.said))
                        .key(format!("{id}-receipt-{}", receipt.id))
                        .font(k.ty.small)
                        .color(c.text_muted)
                        .role("status")
                        .live_region(LiveRegion::Polite)
                        .wrap()
                        .w_full(),
                ),
            );
            if receipt.held {
                let held = receipt.key;
                line = line.child(
                    small_button("Undo".into(), ButtonVariant::Ghost)
                        .on_press(move |app: &mut App| app.undo_answer(&held))
                        .build(k)
                        .label(format!("Undo answer to: {}", receipt.choice))
                        .key(format!("{id}-undo-{}", receipt.id)),
                );
            }
            block = block.child(line);
        }
        let options = asked.asking.filter(|q| !q.options.is_empty());
        if let Some(question) = &options {
            block = block.child(
                row()
                    .key("options")
                    .w_full()
                    .flex_wrap()
                    .gaps(6.0, 6.0)
                    .children(question.options.iter().map(|option| {
                        let starred = option.recommended == Some(true);
                        let (target, run, asked, value) = (
                            key.clone(),
                            question.run.clone(),
                            question.id.clone(),
                            option.id.clone(),
                        );
                        let mut button = small_button(option.title.clone(), ButtonVariant::Neutral)
                            .disabled(!live);
                        if starred {
                            button = button.icon(&icons::STAR);
                        }
                        let button = button
                            .on_press(move |app: &mut App| {
                                app.answer_on_card(&target, &run, &asked, &value)
                            })
                            .build(k)
                            .key(format!("{id}-choice-{}", option.id));
                        if starred {
                            button.label(format!("{}, recommended", option.title))
                        } else {
                            button
                        }
                    })),
            );
            if let Some(reason) = question
                .options
                .iter()
                .find(|option| option.recommended == Some(true))
                .and_then(|option| option.detail.clone().or_else(|| option.subtitle.clone()))
            {
                block = block.child(
                    text(reason)
                        .key("reason")
                        .font(k.ty.small)
                        .color(c.text_muted)
                        .wrap()
                        .max_lines(2)
                        .w_full(),
                );
            }
        }
        if let Some(label) = asked.label.filter(|_| !asked.in_menu) {
            let key = key.clone();
            let variant = if options.is_some() {
                ButtonVariant::GhostMuted
            } else {
                ButtonVariant::Contrast
            };
            // In a row, so it is as wide as its label, not the card.
            block = block.child(
                row().child(
                    small_button(label, variant)
                        .disabled(!live)
                        .on_press(move |app: &mut App| app.answer_questions(&key))
                        .build(k)
                        .key(format!("{id}-answer")),
                ),
            );
        }
        card = card.child(block);
    }
    if let Some(Decision::Proposal(proposal)) = &task.decision {
        card = card.child(proposed(proposal, key.clone(), id, live, k));
    } else if !questioned {
        card = card.child(
            text(narrative.clone())
                .key("sentence")
                .font(k.ty.ui)
                .color(c.text_muted)
                .wrap()
                .max_lines(2)
                .w_full(),
        );
    }

    if let Some(handed) = super::hand_over::handed(task) {
        card = card.child(
            text(handed.clone())
                .key(format!("{id}-handed"))
                .label(handed)
                .font(k.ty.small)
                .color(c.text_muted),
        );
    }
    if let Some((action, label)) = app
        .primary_of(p.installation, task)
        .and_then(|a| label_of(&a, true).map(|l| (a, l)))
    {
        let key = key.clone();
        let control = format!("{id}-primary");
        let mut button = small_button(label, ButtonVariant::Submit).disabled(
            !live || matches!(&action, CardAction::Offer(offer) if offer.unavailable.is_some()),
        );
        if action == CardAction::GoToTab {
            button = button.icon(&icons::PANE);
        }
        card = card.child(
            row().key("act").child(
                button
                    .on_press_tx(move |app: &mut App, tx| {
                        app.do_action(&key, &action);
                        // WARNING: this button leaves with the board, and Rune would hand its focus to the chat.
                        if action == CardAction::GoToTab {
                            app.opened_from_board(control.clone());
                            tx.blur();
                        }
                    })
                    .build(k)
                    .key(format!("{id}-primary")),
            ),
        );
    }

    let mut footer = row()
        .key("footer")
        .w_full()
        .min_h(26.0)
        .flex_wrap()
        .gaps(0.0, 8.0)
        .center_y();
    if let Some(strip) = cards::card_flow(task.flow.as_ref()) {
        let glyphs = flow_glyphs(k, &strip, id);
        let open = key.clone();
        footer = footer.child(
            row()
                .key(format!("{id}-flow"))
                .min_w(0.0)
                .shrink()
                .gap(8.0)
                .h(26.0)
                .px(6.0)
                .ml(-6.0)
                .center_y()
                .radius(6.0)
                .hover(c.hover)
                .focusable(live)
                .focus_ring(2.0, 0.0, c.border_focus)
                .on_press(move |app: &mut App| app.open_card_at_flow(&open))
                .role("button")
                .label(strip.name.clone())
                .child(glyphs)
                .child(
                    text(strip.label.clone())
                        .key("flow-words")
                        .font(k.ty.small)
                        .color(c.text_muted)
                        .truncate()
                        .help_when_truncated(strip.label)
                        .shrink()
                        .a11y_hidden(),
                ),
        );
    }
    let asking = matches!(task.decision, Some(Decision::Question(_)));
    let meta = [
        (app.local_installation() != Some(p.installation)).then(|| ("machine", p.machine.clone())),
        Some((
            "age",
            super::model::card_age(task.at, asking, app.board.now()),
        )),
        // A card the host served from its last projection says when it was derived.
        p.as_of
            .or(task.as_of.filter(|_| task.confirmed == Some(false)))
            .map(|at| ("as-of", as_of_said(at, app.offset()))),
        cards::mr_foot(task).map(|said| ("mr", said)),
    ];
    footer = footer
        .child(el().grow(1.0).a11y_hidden())
        .children(meta.into_iter().flatten().map(|(key, said)| {
            let shown = text(said.clone())
                .key(key)
                .label(said.clone())
                .font(k.ty.small)
                .color(c.text_faint);
            if key == "machine" {
                shown
                    .truncate()
                    .help_when_truncated(said)
                    .min_w(40.0)
                    .shrink()
            } else {
                shown
            }
        }));
    // Pinned to the card's foot, so a row of cards ends level.
    card = card.child(
        col()
            .w_full()
            .grow(1.0)
            .child(el().grow(1.0).a11y_hidden())
            .child(footer),
    );

    let (press, double, enter, carried) = (key.clone(), key.clone(), key.clone(), key.clone());
    let card = card
        .key(id.to_string())
        .draggable(move |_: &App| Some(rune::DragPayload::new(super::MovedCard(carried.clone()))))
        .drag_preview_label(task.name.clone())
        .on_press(move |app: &mut App| {
            if !app
                .placed_by(&press)
                .is_some_and(|p| p.task.queued == Some(true))
            {
                app.click_card(&press, false)
            }
        })
        .on_double_press(move |app: &mut App| {
            if !app
                .placed_by(&double)
                .is_some_and(|p| p.task.queued == Some(true))
            {
                app.click_card(&double, true)
            }
        })
        .focusable(true)
        .on_key(move |app: &mut App, pressed: &rune::KeyEvent, _| {
            if pressed.key == Key::Enter && app.placed_by(&enter).is_some_and(|p| p.as_of.is_none())
            {
                app.open_card(&enter);
                return true;
            }
            false
        })
        .role("button")
        .label(task.name.clone())
        .description(narrative)
        .checked(selected);
    // WARNING: a card that moves to another section or row is a new element, so focus it back.
    // Only the card asked for carries the handler: a handler on every card commits on every scroll.
    let prefix = format!("{watched}-");
    let asked_back = app
        .board
        .refocus
        .clone()
        .filter(|key| *key == watched || key.starts_with(&prefix));
    let card = match asked_back {
        Some(key) => card.on_layout_tx(move |app: &mut App, _, tx| {
            app.board.refocus = None;
            tx.focus_when_shown(key.clone(), true);
        }),
        None => card,
    };
    let dimmed = app.board.needs_only && !needs;
    let opacity = if live { 1.0 } else { 0.6 } * if dimmed { DIMMED } else { 1.0 };
    if opacity < 1.0 {
        card.opacity(opacity)
    } else {
        card
    }
}

pub(crate) fn notices(app: &App, k: &Kit) -> El {
    let mut region = ToastRegion::new();
    for notice in &app.board.notices {
        let id = notice.id;
        let mut toast = Toast::new(format!("notice-{id}"), notice.title.clone())
            .on_close(move |app: &mut App| app.dismiss(id));
        if let Some(detail) = &notice.detail {
            toast = toast.description(detail.clone());
        }
        if !notice.ok {
            toast = toast.lead(icon(&icons::WARNING, 16.0).color(k.c.danger.icon));
        }
        if notice.again.is_some() {
            toast = toast.action(k, "Try again", true, move |app: &mut App, _| {
                app.try_again(id)
            });
        }
        if !notice.undo.is_empty() {
            toast = toast.action(k, "Undo", true, move |app: &mut App, _| app.undo(id));
        }
        region = region.toast(
            toast
                .build(k)
                .on_hover_change(move |app: &mut App, inside, _| app.hold_notice(id, inside)),
        );
    }
    crate::toasts::beside_chat(app, region.build(k))
}
