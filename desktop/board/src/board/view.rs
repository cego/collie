//! The Board drawn: the headline and its filters, the board's own trouble, alerts, then the four
//! Phase columns of cards, in Rune's own look.

use super::cards::{self, CardAction};
use super::model::{self, Column, Placed, column_of, needs_you, not_live_title};
use super::{answers, as_of_said, dialogs};
use crate::record::flow_of;
use crate::record::tabs::recovery_of;
use crate::shell::Page;
use crate::{App, flow, icons};
use collie_desktop_chat::attachments::iso_of;
use collie_desktop_chat::glide::smooth;
use collie_desktop_protocol::generated::{Decision, GlyphState, LostState, State};
use rune::{Color, El, Icon, Key, LiveRegion, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Loader, Menu, MenuItem,
    StateColors, Toast, ToastRegion,
};
use std::collections::HashMap;

const LANE_MIN: f32 = 248.0;
const DONE_MIN: f32 = 204.0;
const DIMMED: f32 = 0.38;
const GAP: f32 = 12.0;
const PAD: f32 = 24.0;

/// The board with its overlays in the window's own layer.
pub fn view_in(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let board = &app.board;
    let placed = model::scoped(&app.machines, app.nav.scope.as_ref(), app.following());
    let ids = card_ids(&placed);
    let mrs: HashMap<String, Vec<cards::FlockMr>> = cards::flock_mrs(&placed).into_iter().collect();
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
                    col().gap(GAP).w_full().children(
                        all.iter()
                            .map(|p| card(app, k, p, &ids[&p.key], mrs.get(&p.key), layer)),
                    ),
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
        .children(
            app.flow
                .as_ref()
                .map(|map| flow::flow_map(map, flow_of, App::step_chosen, k)),
        )
        .child(body);
    let scroll = smooth::<App>(scroll, "board-scroll");
    dialogs::dialog(app, k, layer);
    if !board.notices.is_empty() {
        layer.push(notices(app, k));
    }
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
        .label(format!("{count} selected to file"))
        .child(
            text(format!("{count} selected to file"))
                .font(k.ty.small_medium)
                .color(k.c.text_muted),
        )
        .child(
            Button::new("File into…")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .on_press(App::file_tasks)
                .build(k)
                .key("file-into"),
        )
        .child(
            Button::new("Clear")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(App::clear_filing)
                .build(k)
                .key("clear-filing"),
        )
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

/// Done as a quiet list: each Task's name, how it ended and when, and its Project; unseen first.
fn done_list(app: &App, k: &Kit, done: &[&Placed<'_>], ids: &HashMap<String, String>) -> El {
    let now = app.board.now();
    let offset = app.offset() as i64;
    let (unseen, seen): (Vec<&&Placed<'_>>, Vec<&&Placed<'_>>) =
        done.iter().partition(|p| p.task.unseen == Some(true));
    let rows = unseen.into_iter().chain(seen).map(|p| {
        let task = p.task;
        let ended = match task.state {
            _ if task.landed => "Landed",
            State::Failed => "Failed",
            State::Stopped => "Stopped",
            State::Abandoned => "Abandoned",
            _ => "Finished",
        };
        let at = iso_of(task.ended.unwrap_or(task.at));
        let mut said = vec![
            task.name.clone(),
            format!(
                "{ended} {}",
                crate::record::when::when_at(&at, now, |_| offset)
            ),
        ];
        if app.nav.scope.is_none()
            && let Some(project) = task
                .project_id
                .as_ref()
                .and_then(|id| id.as_ref())
                .and_then(|id| project_name(app, id))
        {
            said.push(project);
        }
        let opens = p.key.clone();
        let watched = &ids[&p.key];
        let key = format!("done-{}", watched.trim_start_matches("card-"));
        let row = Button::new(said.join(" · "))
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .on_press(move |app: &mut App| app.open_card(&opens))
            .build(k)
            .key(key.clone());
        let prefix = format!("{watched}-");
        let row = if app
            .board
            .refocus
            .as_ref()
            .is_some_and(|asked| asked == watched || asked.starts_with(&prefix))
        {
            row.on_layout_tx(move |app: &mut App, _, tx| {
                app.board.refocus = None;
                tx.focus_when_shown(key.clone(), true);
            })
        } else {
            row
        };
        if app.board.needs_only && !needs_you(task) {
            row.opacity(DIMMED)
        } else {
            row
        }
    });
    col().key("done-list").gap(2.0).w_full().children(rows)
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
fn fold_title(k: &Kit, title: &str) -> El {
    text(title.to_string())
        .font(k.ty.small_medium)
        .color(k.c.text_muted)
        .a11y_hidden()
}

/// The scope's Tasks archived off the board, each opening on its Overview; each Machine is read
/// a page at a time and one that could not be read is retried alone.
fn archived(app: &App, k: &Kit) -> El {
    let finished = &app.board.finished;
    let title = "Finished earlier";
    let mut part = col()
        .key("finished-archived")
        .role("group")
        .label("Archived Tasks")
        .gap(10.0)
        .w_full()
        .child(disclosure(
            k,
            "finished-earlier",
            fold_title(k, title),
            title.to_string(),
            finished.open,
            App::toggle_finished,
        ));
    if !finished.open {
        return part;
    }
    let machine = |installation: &str| {
        app.machines
            .iter()
            .find(|shown| shown.machine.installation == installation)
            .map_or_else(
                || installation.to_string(),
                |shown| shown.machine.name.clone(),
            )
    };
    let now = app.board.now();
    let offset = app.offset() as i64;
    let shown = finished.shown();
    let rows = shown.iter().map(|task| {
        let mut said = vec![task.label.clone()];
        if app.nav.scope.is_none()
            && let Some(project) = task
                .project_id
                .as_ref()
                .and_then(|id| project_name(app, id))
        {
            said.push(project);
        }
        said.push(format!("on {}", machine(&task.installation)));
        said.extend(task.workflow.clone());
        said.push(match task.runs as i64 {
            1 => "1 Run".to_string(),
            n => format!("{n} Runs"),
        });
        said.push(format!(
            "archived {}",
            crate::record::when::when_at(&iso_of(task.archived_at), now, |_| offset)
        ));
        let opens = task
            .run
            .clone()
            .map(|run| (task.installation.clone(), task.task.clone(), run));
        Button::new(said.join(" · "))
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .disabled(opens.is_none())
            .on_press(move |app: &mut App| {
                if let Some((installation, task, run)) = opens.clone() {
                    app.open_finished(installation, task, run);
                }
            })
            .build(k)
            .key(format!("finished-task-{}-{}", task.installation, task.task))
    });
    part = part.child(col().gap(4.0).w_full().children(rows));
    for (installation, source) in &finished.sources {
        if source.reading {
            part = part.child(
                text(format!("Reading {}…", machine(installation)))
                    .key(format!("finished-reading-{installation}"))
                    .font(k.ty.small)
                    .color(k.c.text_muted),
            );
        }
        if let Some(why) = &source.failed {
            let again = installation.clone();
            part = part.child(
                row()
                    .gap(8.0)
                    .center_y()
                    .w_full()
                    .child(
                        text(format!(
                            "{}'s archived Tasks could not be read: {why}",
                            machine(installation)
                        ))
                        .key(format!("finished-unread-{installation}"))
                        .role("alert")
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .grow(1.0)
                        .min_w(0.0),
                    )
                    .child(
                        Button::new("Retry")
                            .variant(ButtonVariant::Outline)
                            .control_size(ControlSize::Small)
                            .on_press(move |app: &mut App| app.retry_finished(&again))
                            .build(k)
                            .key(format!("finished-retry-{installation}")),
                    ),
            );
        }
    }
    let settled = finished
        .sources
        .values()
        .all(|source| !source.reading && source.failed.is_none());
    if finished.more() {
        part = part.child(
            Button::new("Older")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(App::older_finished)
                .build(k)
                .key("finished-older"),
        );
    } else if shown.is_empty() && settled {
        part = part.child(
            text("No Task here has been archived.")
                .key("finished-none")
                .font(k.ty.small)
                .color(k.c.text_muted),
        );
    }
    part
}

fn project_name(app: &App, id: &collie_desktop_protocol::generated::ProjectId) -> Option<String> {
    app.machines
        .iter()
        .filter(|shown| shown.machine.installation == id.installation)
        .flat_map(|shown| &shown.projects)
        .find(|project| project.id == id.id)
        .map(|project| project.name.clone())
}

/// A row that opens and closes what follows it, with a chevron that says which.
fn disclosure(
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
/// A Step's glyph and its tone, as `FlowGlyph.vue` draws it.
fn glyph_of(k: &Kit, state: &GlyphState) -> (&'static Icon, Color) {
    match state {
        GlyphState::Done => (&icons::STEP_DONE, k.c.success.fg),
        GlyphState::Running => (&icons::STEP_RUNNING, k.c.info.fg),
        GlyphState::NeedsYou => (&icons::STEP_NEEDS_YOU, k.c.warning.fg),
        GlyphState::Failed => (&icons::STEP_FAILED, k.c.danger.fg),
        GlyphState::Waiting => (&icons::STEP_WAITING, k.c.text_muted),
        GlyphState::Stopped => (&icons::STEP_STOPPED, k.c.text_muted),
        GlyphState::NotRun => (&icons::STEP_NOT_RUN, k.c.text_faint),
        GlyphState::Expected => (&icons::STEP_EXPECTED, k.c.text_faint),
    }
}

fn dot(k: &Kit, state: &GlyphState) -> El {
    let (glyph, color) = glyph_of(k, state);
    icon(glyph, 13.0).color(color)
}
/// A card state's tone, as today's badge colours it: warning, info, success, error or none.
fn state_tone<'k>(k: &'k Kit, state: &State) -> Option<&'k StateColors> {
    match state {
        State::Blocked => Some(&k.c.warning),
        State::Active => Some(&k.c.info),
        State::Failed => Some(&k.c.danger),
        State::Done => Some(&k.c.success),
        State::Quiet | State::Stopped | State::Abandoned => None,
    }
}

/// A small soft pill: a card's state, or Unseen.
fn pill(k: &Kit, key: &str, said: &str, tone: Option<&StateColors>) -> El {
    let (fill, ink) = match tone {
        Some(tone) => (tone.bg, tone.fg),
        None => (k.c.layer_02, k.c.text_muted),
    };
    el().key(key.to_string())
        .h(18.0)
        .px(6.0)
        .radius(4.0)
        .fill(fill)
        .center()
        .child(text(said.to_string()).font(k.ty.small_medium).color(ink))
}

/// A card action as this board does it, or none where Desktop has no way to yet.
fn label_of(action: &CardAction, primary: bool) -> Option<String> {
    Some(match action {
        CardAction::GoToTab => (if primary {
            "Go to pane"
        } else {
            "Go to its terminals"
        })
        .into(),
        CardAction::OpenTask => "Open the Task".into(),
        CardAction::ChatAboutTask => "Chat about this Task".into(),
        CardAction::CheckOutput => "Check output…".into(),
        CardAction::Attach => "Attach files…".into(),
        CardAction::Steer => "Steer…".into(),
        CardAction::OpenMr { mr, named } => {
            mr.url()?;
            cards::open_mr_label(mr, primary, named.as_deref())
        }
        CardAction::Offer(offer) => offer.unavailable.as_ref().map_or_else(
            || offer.title.clone(),
            |why| format!("{} — {why}", offer.title),
        ),
        CardAction::Offers => "What it offers…".into(),
        CardAction::Resume => (if primary { "Resume" } else { "Resume run" }).into(),
        CardAction::FollowUp => "Follow-up run".into(),
        CardAction::Hold { set } => (if *set { "Hold run" } else { "Release hold" }).into(),
        CardAction::Stop => "Stop run".into(),
        CardAction::Dispose {
            disposition, named, ..
        } => cards::dispose_label(*disposition, named.as_deref()),
        CardAction::Acknowledge => (if primary { "Acknowledge" } else { "Mark seen" }).into(),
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

fn small_button(label: String, variant: ButtonVariant) -> Button {
    Button::new(label)
        .variant(variant)
        .control_size(ControlSize::Small)
}

/// A small button that narrows to the room it has, cutting its label short but still read
/// whole, and shown whole on hover.
fn fitting_button(
    k: &Kit,
    label: String,
    variant: ButtonVariant,
    press: impl Fn(&mut App) + 'static,
) -> El {
    let shown = label.clone();
    small_button(label, variant)
        .label_with(move |font, ink| {
            text(shown.clone())
                .font(font)
                .color(ink)
                .truncate()
                .help_when_truncated(shown)
                .min_w(0.0)
                .shrink()
        })
        .on_press(press)
        .build(k)
        .min_w(0.0)
        .shrink()
}

fn card(
    app: &App,
    k: &Kit,
    p: &Placed<'_>,
    id: &str,
    mrs: Option<&Vec<cards::FlockMr>>,
    layer: &mut Vec<El>,
) -> El {
    let task = p.task;
    let key = p.key.clone();
    let live = p.as_of.is_none();
    let queued = task.queued == Some(true);
    let selected = app
        .chat
        .about
        .as_ref()
        .is_some_and(|about| about.machine == p.machine && about.task == task.id);
    let c = &k.c;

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
    let open = app.board.menu.as_deref() == Some(key.as_str());
    let trigger = IconButton::new(&icons::MORE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(format!("Actions for {}", task.name))
        .help("Actions")
        .expanded(open)
        .on_press({
            let key = key.clone();
            move |app: &mut App| {
                app.board.menu = if app.board.menu.as_deref() == Some(key.as_str()) {
                    None
                } else {
                    Some(key.clone())
                }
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
                !live || matches!(&action, CardAction::Offer(offer) if offer.unavailable.is_some()),
            );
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
    let menu = menu.build(k, layer);

    // Its name, then how it stands and where its work is.
    let mut status = row().key("status").w_full().gap(6.0).center_y().children(
        (queued || task.state != State::Blocked).then(|| {
            pill(
                k,
                "state",
                cards::card_state_label(task),
                if queued {
                    None
                } else {
                    state_tone(k, &task.state)
                },
            )
        }),
    );
    if task.unseen == Some(true) {
        status = status.child(
            pill(k, "unseen", "Unseen", Some(&c.info))
                .role("status")
                .label("Unseen"),
        );
    }
    let place = cards::repo_and_branch(task);
    if !place.is_empty() {
        status = status.child(
            text(place)
                .key("repo")
                .font(k.ty.small)
                .color(c.text_faint)
                .truncate()
                .grow(1.0)
                .shrink(),
        );
    }
    let head = row().w_full().items_start().gap(6.0).child(
        col()
            .grow(1.0)
            .shrink()
            .gap(6.0)
            .child({
                // The name always opens its record, a saved card's too, as stable's does.
                let opens = key.clone();
                let name = text(task.name.clone())
                    .key("name")
                    .font(k.ty.ui_medium)
                    .color(c.text_strong)
                    .wrap()
                    .max_lines(2)
                    .w_full()
                    .a11y_hidden();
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
                    .child(name)
            })
            .child(status.a11y_hidden()),
    );
    let head = head.child(el().mt(-3.0).mr(-4.0).child(menu));
    let needs = needs_you(task);
    let badge = needs.then(|| {
        row().child(
            pill(k, "needs", "Needs you", Some(&c.warning))
                .role("status")
                .label("Needs you"),
        )
    });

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
        .gap(10.0)
        .pt(12.0)
        .px(14.0)
        .pb(10.0)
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
        .children(badge)
        .child(head)
        .child(
            text(narrative.clone())
                .key("sentence")
                .font(k.ty.ui)
                .color(c.text_muted)
                .wrap()
                .max_lines(3)
                .w_full(),
        );

    // Its merge requests, where it has several or another Machine holds one too: each one's
    // line, then its actions on a row of their own that wraps on a narrow card.
    if let Some(mrs) = mrs {
        let mut list = col().key("mrs").gap(8.0).w_full();
        for (at, one) in mrs.iter().enumerate() {
            let mut actions = row()
                .key("actions")
                .w_full()
                .flex_wrap()
                .gaps(2.0, 4.0)
                // Ghost buttons: their labels line up with the line above.
                .ml(-10.0);
            if let Some((label, url)) = &one.mr.open {
                let url = url.clone();
                actions = actions.child(
                    fitting_button(k, label.clone(), ButtonVariant::GhostMuted, move |app| {
                        app.open_link(url.clone())
                    })
                    .key(format!("{id}-mr-{at}-open")),
                );
            }
            if one.links.len() > 1 {
                for (n, link) in one.links.iter().enumerate() {
                    let to = link.key.clone();
                    actions = actions.child(
                        fitting_button(
                            k,
                            format!("on {}", link.machine),
                            ButtonVariant::GhostFaint,
                            move |app| app.open_card(&to),
                        )
                        .key(format!("{id}-mr-{at}-on-{n}")),
                    );
                }
            }
            list = list.child(
                col()
                    .key(format!("mr-{at}"))
                    .w_full()
                    .gap(2.0)
                    .child(
                        text(one.mr.line.clone())
                            .key("line")
                            .font(k.ty.small.lh(16.0))
                            .color(c.text_muted)
                            .wrap()
                            .max_lines(2)
                            .help_when_truncated(one.mr.line.clone())
                            .w_full(),
                    )
                    .child(actions),
            );
        }
        card = card.child(list);
    }

    // Its Linear issue, once Linear confirmed it was made or taken in.
    if let Some(linear) = &task.linear {
        let url = linear.url.clone();
        card = card.child(
            row().key("linear").w_full().ml(-10.0).child(
                fitting_button(
                    k,
                    format!("{} in Linear", linear.identifier),
                    ButtonVariant::GhostMuted,
                    move |app| app.open_link(url.clone()),
                )
                .key(format!("{id}-linear")),
            ),
        );
    }

    // Its Flow strip, which opens its record.
    if let Some(strip) = cards::card_flow(task.flow.as_ref()) {
        let glyphs = row()
            .gap(2.0)
            .center_y()
            .a11y_hidden()
            .children(strip.run.iter().map(|(g, folded)| {
                match folded {
                    Some(n) => row()
                        .gap(3.0)
                        .center_y()
                        .child(dot(k, &g.state))
                        .child(text(format!("{n}")).font(k.ty.small).color(c.text_faint)),
                    None => dot(k, &g.state).help(g.title.clone()),
                }
            }))
            .children((!strip.release.is_empty()).then(|| {
                row()
                    .gap(2.0)
                    .ml(6.0)
                    .center_y()
                    .children(strip.release.iter().map(|g| dot(k, &g.state)))
            }));
        let open = key.clone();
        card = card.child(
            row()
                .key(format!("{id}-flow"))
                .w_full()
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
                    text(strip.label)
                        .font(k.ty.small)
                        .color(c.text_muted)
                        .truncate()
                        .grow(1.0)
                        .shrink()
                        .a11y_hidden(),
                ),
        );
    }
    if let Some(drift) = &task.drift {
        card = card.child(
            text(drift.clone())
                .key("drift")
                .font(k.ty.small)
                .color(c.warning.fg)
                .wrap()
                .w_full(),
        );
    }

    let recovery = recovery_of(
        task.park.as_ref().and_then(Option::as_ref),
        task.recovery.as_deref(),
        2,
    );
    if let Some(report) = &latest_report {
        card = card.child(crate::record::reports::report(
            report,
            p.installation,
            &task.id,
            k,
        ));
    }
    if (latest_report.is_some() || !recovery.history.is_empty())
        && latest_report.as_ref().is_none_or(|report| {
            report.state != collie_desktop_protocol::generated::NarrativeState::Ready
        })
    {
        let retries = latest_report
            .as_ref()
            .and_then(|report| report.retries.clone());
        let retry_installation = retries.as_ref().map_or_else(
            || p.installation.to_string(),
            |(installation, _)| installation.clone(),
        );
        let retry_run = retries.map_or_else(|| task.run.clone(), |(_, run)| run);
        let installation = retry_installation.clone();
        let run = retry_run.clone();
        card = card.child(
            Button::new("Retry report preparation")
                .on_press(move |app: &mut App| {
                    app.retry_reports(retry_installation.clone(), retry_run.clone())
                })
                .build(k)
                .key("retry-reports"),
        );
        card = card.child(
            Button::new("Read recovery detail")
                .on_press(move |app: &mut App| {
                    let machine = app
                        .machines
                        .iter()
                        .find(|one| one.machine.installation == installation)
                        .map(|one| one.machine.name.clone())
                        .unwrap_or_else(|| installation.clone());
                    app.open_record(installation.clone(), run.clone(), machine, Some("summary"));
                })
                .build(k)
                .label("Read complete legacy recovery detail; report preparing or unavailable")
                .key("legacy-recovery"),
        );
    }

    // What it asks: questions, or a proposal to review.
    let asks = |key: &str, said: String| {
        col().key(key.to_string()).gap(8.0).w_full().child(
            text(said)
                .font(k.ty.ui_medium)
                .color(c.text_base)
                .wrap()
                .max_lines(2)
                .w_full(),
        )
    };
    if let Some(asked) = answers::card_question(task, p.installation, &app.board.answering) {
        let mut block = asks("question", asked.text);
        block = match (asked.pending, asked.label) {
            (Some(pending), _) => block.child(
                text(pending)
                    .key("pending-answer")
                    .font(k.ty.small)
                    .color(c.text_muted)
                    .role("status")
                    .live_region(LiveRegion::Polite)
                    .wrap()
                    .w_full(),
            ),
            (None, Some(label)) => {
                let key = key.clone();
                // In a row, so it is as wide as its label, not the card.
                block.child(
                    row().child(
                        small_button(label, ButtonVariant::Contrast)
                            .disabled(!live)
                            .on_press(move |app: &mut App| app.answer_questions(&key))
                            .build(k)
                            .key(format!("{id}-answer")),
                    ),
                )
            }
            (None, None) => block,
        };
        card = card.child(block);
    } else if let Some(Decision::Proposal(proposal)) = &task.decision {
        let key = key.clone();
        card = card.child(
            asks("proposal", proposal.text.clone()).child(
                row().child(
                    small_button("Review…".into(), ButtonVariant::Contrast)
                        .disabled(!live)
                        .on_press(move |app: &mut App| app.review(&key))
                        .build(k)
                        .key(format!("{id}-review")),
                ),
            ),
        );
    }

    // Where it is, how old, as of when, its agents; and the one action that ends its wait.
    let working = task
        .agents
        .iter()
        .filter(|one| one.status != crate::record::agents::ENDED)
        .count();
    let agents = match working {
        0 => None,
        1 => Some("1 agent".to_string()),
        n => Some(format!("{n} agents")),
    };
    let foot: Vec<String> = [
        queued.then(|| "0 Runs".to_string()),
        (!p.place.is_empty()).then(|| p.place.clone()),
        Some(super::model::age_at(task, app.board.now())),
        // A card the host served from its last projection says when it was derived.
        p.as_of
            .or(task.as_of.filter(|_| task.confirmed == Some(false)))
            .map(|at| as_of_said(at, app.offset())),
        agents,
    ]
    .into_iter()
    .flatten()
    .collect();
    let mut footer = row()
        .key("footer")
        .w_full()
        .min_h(28.0)
        .gap(8.0)
        .center_y()
        .child(
            text(foot.join(" · "))
                .key("facts")
                .font(k.ty.small)
                .color(c.text_faint)
                .truncate()
                .grow(1.0)
                .shrink(),
        );
    if let Some((action, label)) =
        cards::primary_action(task).and_then(|a| label_of(&a, true).map(|l| (a, l)))
    {
        let key = key.clone();
        let control = format!("{id}-primary");
        let mut button = small_button(label, ButtonVariant::Neutral).disabled(
            !live || matches!(&action, CardAction::Offer(offer) if offer.unavailable.is_some()),
        );
        if action == CardAction::GoToTab {
            button = button.icon(&icons::PANE);
        }
        footer = footer.child(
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
        );
    }
    // Pinned to the card's foot, so a row of cards ends level.
    card = card.child(
        col()
            .w_full()
            .grow(1.0)
            .child(el().grow(1.0).a11y_hidden())
            .child(el().h(1.0).w_full().fill(c.border_weak).a11y_hidden())
            .child(footer.pt(8.0)),
    );

    let (press, double, enter) = (key.clone(), key.clone(), key.clone());
    let card = card
        .key(id.to_string())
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

fn notices(app: &App, k: &Kit) -> El {
    let mut region = ToastRegion::new();
    for notice in &app.board.notices {
        let id = notice.id;
        let mut toast = Toast::new(format!("notice-{id}"), notice.title.clone())
            .on_close(move |app: &mut App| app.dismiss(id));
        if !notice.ok {
            toast = toast.lead(icon(&icons::WARNING, 16.0).color(k.c.danger.icon));
        }
        if notice.again.is_some() {
            toast = toast.action(k, "Try again", true, move |app: &mut App, _| {
                app.try_again(id)
            });
        }
        region = region.toast(
            toast
                .build(k)
                .on_hover_change(move |app: &mut App, inside, _| app.hold_notice(id, inside)),
        );
    }
    crate::toasts::beside_chat(app, region.build(k))
}
